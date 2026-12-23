// Regression tests for independent non-admin jam judges (GitHub Issue #667):
// - GET /api/jams/:slug exposes is_judge only for callers on jam_judges
// - GET /api/jams/:slug/judge (and by id) returns criteria, active entries, conflict flags, lock/freeze state,
//   and ONLY the caller's own saved scores/rankings (never another judge's)
// - POST /api/jams/:slug/judge/scores and /rankings enforce: signed-in user, roster membership (not_a_judge 403),
//   no impersonation (not_this_judge 403), unfrozen results (results_frozen 409), fresh MFA (mfa_setup_required / mfa_required 403),
//   conflict of interest (conflict_of_interest 403), event criteria & 1-5 validation, and entered_by audit column
// - End-to-end cash-prize official jam freezes cleanly with 1 admin judge + 1 independent non-admin judge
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

const { Hono } = await import('hono');
const { api } = await import('../src/routes/api.ts');
const { admin } = await import('../src/routes/admin.ts');
const { withLicense } = await import('../src/license.ts');
const { getSettings, putSettings } = await import('../src/settings.ts');

const SITES = { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: 'hearthcade.com' };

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
  let chain = Promise.resolve();
  const one = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}

async function createHarness() {
  const DB = d1();
  const env = {
    DB,
    SESSION_SECRET: 'test-session-secret',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    DEPLOY_DRIVER: 'local',
    DEV_MAIL: '1',
  };
  const q = (s, ...a) => DB.sql.prepare(s).run(...a);
  await getSettings(env, true);
  await putSettings(env, { admin_strong_auth: true, jam_cash_prizes_enabled: true });

  const app = new Hono();
  app.use('*', async (c, next) => {
    const uid = c.req.header('x-test-user');
    const site = c.req.header('x-test-site') || 'play';
    if (uid) {
      const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
      if (row) c.set('user', withLicense(row));
    }
    c.set('sites', SITES);
    c.set('site', site);
    c.set('origin', SITES[site] || SITES.play);
    c.set('reqOrigin', new URL(c.req.url).origin);
    await next();
  });
  app.route('/api/admin', admin);
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code, hint: e.hint }, { status: e.status || 500 }));

  const addUser = (id, opts = {}) => {
    const t = opts.created_at ?? (Date.now() - 30 * 86400_000);
    q(
      `INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, creator_until, created_at, email_verified_at, totp_enabled_at)
       VALUES (?, ?, ?, '', ?, 'active', ?, ?, ?, ?, ?, ?)`,
      id,
      opts.email ?? `${id}@test.example`,
      opts.name ?? id,
      opts.role ?? 'user',
      opts.creator ?? 0,
      opts.creator_plan ?? null,
      opts.creator_until ?? null,
      t,
      t,
      opts.totp_enabled_at ?? null,
    );
  };

  const addSession = (userId, token, opts = {}) => {
    const t = Date.now();
    const id = createHash('sha256').update(token).digest('hex');
    const site = opts.site === 'admin' ? 'admin' : 'app';
    q(
      'INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      userId,
      t,
      t + 86400_000,
      opts.mfaAt ?? null,
      opts.confirmedAt ?? null,
      site,
    );
    return site === 'admin' ? `__Host-gcp_admin=${token}` : `__Secure-gcp_session=${token}`;
  };

  const addGame = (id, ownerId, opts = {}) => {
    const t = Date.now();
    q(
      `INSERT INTO projects (id, owner_id, slug, title, tagline, status, shelf, price_cents, live_version, published_at, open_implementation, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Tagline', 'live', 'main', 0, 1, ?, 0, ?, ?)`,
      id, ownerId, opts.slug ?? id, opts.title ?? `Game ${id}`, t, t, t,
    );
  };

  const execCtx = { waitUntil: (p) => { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };
  const call = async (method, path, { user = null, site = 'play', body, cookie } = {}) => {
    const base = site === 'admin' ? SITES.admin : SITES.play;
    const headers = { 'x-test-site': site };
    if (user) headers['x-test-user'] = user;
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await app.request(base + '/api' + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, env, execCtx);
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };

  return { DB, env, q, addUser, addSession, addGame, call };
}

test('Independent non-admin judge: load, score, rank, privacy, auth/MFA/conflict/impersonation guards, and cash-prize freeze', async () => {
  const h = await createHarness();
  const nowMs = Date.now();
  const D = 86400_000;

  h.addUser('u_admin', { role: 'admin', creator: 1, creator_plan: 'lifetime', totp_enabled_at: nowMs - D });
  h.addUser('u_indep', { email: 'indep@jury.example', totp_enabled_at: nowMs - D });
  h.addUser('u_indep_nomfa', { email: 'nomfa@jury.example' });
  h.addUser('u_other_judge', { email: 'other@jury.example', totp_enabled_at: nowMs - D });
  h.addUser('u_outsider', { email: 'outsider@test.example', totp_enabled_at: nowMs - D });
  h.addUser('u_dev1');
  h.addUser('u_dev2');
  h.addUser('u_dev3');
  h.addUser('u_dq');

  h.addGame('g1', 'u_dev1', { slug: 'star-drift', title: 'Star Drift' });
  h.addGame('g2', 'u_dev2', { slug: 'moss-keep', title: 'Moss Keep' });
  h.addGame('g3', 'u_dev3', { slug: 'collab-quest', title: 'Collab Quest' });
  h.addGame('g_dq', 'u_dq', { slug: 'broken-game', title: 'Broken Game' });
  // Make u_indep a collaborator on g3 to verify conflict detection & blocking
  h.q("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('g3', 'u_indep', 'member', 'u_dev3', 0, 0)");

  const adminCookie = h.addSession('u_admin', 'adm_tok', { site: 'admin', mfaAt: nowMs, confirmedAt: nowMs });
  const indepFresh = h.addSession('u_indep', 'ind_fresh', { mfaAt: nowMs, confirmedAt: nowMs });
  const indepStale = h.addSession('u_indep', 'ind_stale', { mfaAt: nowMs - 3600_000, confirmedAt: nowMs });
  const noMfaCookie = h.addSession('u_indep_nomfa', 'nomfa_tok', { mfaAt: null, confirmedAt: nowMs });
  const outsiderCookie = h.addSession('u_outsider', 'out_tok', { mfaAt: nowMs, confirmedAt: nowMs });

  const aCall = (method, path, body) => h.call(method, path, { user: 'u_admin', site: 'admin', cookie: adminCookie, body });

  // Create official jury jam with £250 cash prize
  const created = await aCall('POST', '/admin/jams', {
    title: 'Independent Jury Jam',
    theme: 'Signal',
    starts_at: nowMs,
    ends_at: nowMs + 2 * D,
    voting_ends_at: nowMs + 4 * D,
    allow_free_entry: true,
    judging_mode: 'jury',
    audit_hours: 0,
    criteria: ['Fun', 'Craft'],
  });
  assert.equal(created.status, 200);
  const jid = created.body.id;
  const slug = created.body.slug;
  h.q('UPDATE jams SET starts_at = ?, ends_at = ?, voting_ends_at = ? WHERE id = ?', nowMs - 5 * D, nowMs - 3 * D, nowMs - D, jid);

  assert.equal((await aCall('POST', `/admin/jams/${jid}/prizes`, {
    slot_key: 'grand_cash',
    track: 'overall',
    recipient_role: 'creator',
    rank_from: 1,
    rank_to: 1,
    kind: 'cash_gbp',
    label_i18n: { en: 'Grand Cash Prize' },
    amount_pence: 25000,
  })).status, 200);

  // Assign 1 internal admin judge + 2 independent non-admin judges + 1 independent judge without MFA
  assert.equal((await aCall('POST', `/admin/jams/${jid}/judges`, { user_id: 'u_admin', is_independent: false })).status, 200);
  assert.equal((await aCall('POST', `/admin/jams/${jid}/judges`, { user_id: 'u_indep', is_independent: true })).status, 200);
  assert.equal((await aCall('POST', `/admin/jams/${jid}/judges`, { user_id: 'u_indep_nomfa', is_independent: true })).status, 200);
  assert.equal((await aCall('POST', `/admin/jams/${jid}/judges`, { user_id: 'u_other_judge', is_independent: true })).status, 200);

  // Seed entries + disqualify g_dq
  h.q(
    `INSERT INTO jam_entries (jam_id, project_id, user_id, version, locked_version, submitted_at)
     VALUES (?, 'g1', 'u_dev1', 1, 1, ?), (?, 'g2', 'u_dev2', 1, 1, ?), (?, 'g3', 'u_dev3', 1, 1, ?), (?, 'g_dq', 'u_dq', 1, 1, ?)`,
    jid, nowMs - 4 * D + 10, jid, nowMs - 4 * D + 20, jid, nowMs - 4 * D + 30, jid, nowMs - 4 * D + 40,
  );
  assert.equal((await aCall('POST', `/admin/jams/${jid}/entries/g_dq/disqualify`, { disqualified: true, reason: 'broken' })).status, 200);

  // Admin scores g1 and g2 (internal judge) so cash freeze will require the independent judge too
  assert.equal((await aCall('POST', `/admin/jams/${jid}/jury-scores`, { project_id: 'g1', scores: { Fun: 5, Craft: 5 }, comment: 'Top pick' })).status, 200);
  assert.equal((await aCall('POST', `/admin/jams/${jid}/jury-scores`, { project_id: 'g2', scores: { Fun: 3, Craft: 3 } })).status, 200);

  // Public jam endpoint exposes is_judge only to roster members
  assert.equal((await h.call('GET', `/jams/${slug}`)).body.is_judge, false);
  assert.equal((await h.call('GET', `/jams/${slug}`, { user: 'u_outsider', cookie: outsiderCookie })).body.is_judge, false);
  assert.equal((await h.call('GET', `/jams/${slug}`, { user: 'u_indep', cookie: indepFresh })).body.is_judge, true);

  // 1) Signed-out requests rejected (401)
  assert.equal((await h.call('GET', `/jams/${slug}/judge`)).status, 401);
  assert.equal((await h.call('POST', `/jams/${slug}/judge/scores`, { body: { project_id: 'g1', scores: { Fun: 5 } } })).status, 401);
  assert.equal((await h.call('POST', `/jams/${slug}/judge/rankings`, { body: { batch_id: 'b1', order: ['g1', 'g2'] } })).status, 401);

  // 2) Non-judge rejected (403 not_a_judge)
  const njGet = await h.call('GET', `/jams/${slug}/judge`, { user: 'u_outsider', cookie: outsiderCookie });
  assert.equal(njGet.status, 403);
  assert.equal(njGet.body.code, 'not_a_judge');
  const njScore = await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_outsider', cookie: outsiderCookie, body: { project_id: 'g1', scores: { Fun: 5 } } });
  assert.equal(njScore.status, 403);
  assert.equal(njScore.body.code, 'not_a_judge');
  const njRank = await h.call('POST', `/jams/${slug}/judge/rankings`, { user: 'u_outsider', cookie: outsiderCookie, body: { batch_id: 'b1', order: ['g1', 'g2'] } });
  assert.equal(njRank.status, 403);
  assert.equal(njRank.body.code, 'not_a_judge');

  // 3) Independent judge can read workspace by slug AND by jam id; disqualified entry excluded; conflict flagged; admin's scores hidden
  const viewBySlug = await h.call('GET', `/jams/${slug}/judge`, { user: 'u_indep', cookie: indepFresh });
  assert.equal(viewBySlug.status, 200);
  assert.equal(viewBySlug.headers.get('cache-control'), 'private, no-store');
  assert.equal(viewBySlug.body.judge.is_independent, true);
  assert.equal(viewBySlug.body.frozen, false);
  assert.equal(viewBySlug.body.mfa_setup, true);
  assert.equal(viewBySlug.body.mfa_verified, true);
  assert.deepEqual(viewBySlug.body.jam.criteria, ['Fun', 'Craft']);
  assert.deepEqual(viewBySlug.body.entries.map((e) => e.project_id), ['g1', 'g2', 'g3']);
  assert.equal(viewBySlug.body.entries.find((e) => e.project_id === 'g1').has_conflict, false);
  assert.equal(viewBySlug.body.entries.find((e) => e.project_id === 'g3').has_conflict, true);
  assert.deepEqual(viewBySlug.body.my_scores, []); // admin's scores never leak
  assert.deepEqual(viewBySlug.body.my_rankings, []);

  const viewById = await h.call('GET', `/jams/${jid}/judge`, { user: 'u_indep', cookie: indepFresh });
  assert.equal(viewById.status, 200);
  assert.equal(viewById.body.jam.id, jid);

  // 4) Unverified MFA rejected (403 mfa_setup_required / mfa_required)
  const noSetupScore = await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_indep_nomfa', cookie: noMfaCookie, body: { project_id: 'g1', scores: { Fun: 4, Craft: 4 } } });
  assert.equal(noSetupScore.status, 403);
  assert.equal(noSetupScore.body.code, 'mfa_setup_required');

  const staleScore = await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_indep', cookie: indepStale, body: { project_id: 'g1', scores: { Fun: 4, Craft: 4 } } });
  assert.equal(staleScore.status, 403);
  assert.equal(staleScore.body.code, 'mfa_required');
  const staleRank = await h.call('POST', `/jams/${slug}/judge/rankings`, { user: 'u_indep', cookie: indepStale, body: { batch_id: 'b1', order: ['g1', 'g2'] } });
  assert.equal(staleRank.status, 403);
  assert.equal(staleRank.body.code, 'mfa_required');

  const staleView = await h.call('GET', `/jams/${slug}/judge`, { user: 'u_indep', cookie: indepStale });
  assert.equal(staleView.body.mfa_setup, true);
  assert.equal(staleView.body.mfa_verified, false);

  // 5) Impersonation rejected (403 not_this_judge)
  const impScore = await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_indep', cookie: indepFresh, body: { judge_id: 'u_other_judge', project_id: 'g1', scores: { Fun: 1, Craft: 1 } } });
  assert.equal(impScore.status, 403);
  assert.equal(impScore.body.code, 'not_this_judge');
  const impRank = await h.call('POST', `/jams/${slug}/judge/rankings`, { user: 'u_indep', cookie: indepFresh, body: { judge_id: 'u_other_judge', batch_id: 'b1', order: ['g1', 'g2'] } });
  assert.equal(impRank.status, 403);
  assert.equal(impRank.body.code, 'not_this_judge');

  // 6) Conflict of interest rejected (403 conflict_of_interest) on scores AND rankings
  const confScore = await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_indep', cookie: indepFresh, body: { project_id: 'g3', scores: { Fun: 5, Craft: 5 } } });
  assert.equal(confScore.status, 403);
  assert.equal(confScore.body.code, 'conflict_of_interest');
  const confRank = await h.call('POST', `/jams/${slug}/judge/rankings`, { user: 'u_indep', cookie: indepFresh, body: { batch_id: 'b1', order: ['g1', 'g3'] } });
  assert.equal(confRank.status, 403);
  assert.equal(confRank.body.code, 'conflict_of_interest');

  // 7) Criteria & range validation (400)
  assert.equal((await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_indep', cookie: indepFresh, body: { project_id: 'g1', scores: { Unknown: 4 } } })).status, 400);
  assert.equal((await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_indep', cookie: indepFresh, body: { project_id: 'g1', scores: { Fun: 6 } } })).status, 400);

  // 8) Independent non-admin judge saves complete rubric scores + Round 2 ranking
  const okS1 = await h.call('POST', `/jams/${slug}/judge/scores`, {
    user: 'u_indep', cookie: indepFresh,
    body: { project_id: 'g1', scores: { Fun: 5, Craft: 4 }, note: 'Sharp loop' },
  });
  assert.equal(okS1.status, 200);
  const okS2 = await h.call('POST', `/jams/${slug}/judge/scores`, {
    user: 'u_indep', cookie: indepFresh,
    body: { project_id: 'g2', scores: { Fun: 3, Craft: 4 }, note: 'Great art' },
  });
  assert.equal(okS2.status, 200);
  const okRk = await h.call('POST', `/jams/${slug}/judge/rankings`, {
    user: 'u_indep', cookie: indepFresh,
    body: { batch_id: 'finalists', round: 2, order: ['g1', 'g2'], note: 'g1 ahead on feel' },
  });
  assert.equal(okRk.status, 200);
  assert.equal(okRk.body.batch_id, 'r2:finalists');

  // Verify entered_by stored as the judge themselves
  const stored = h.DB.sql.prepare("SELECT judge_id, entered_by, score, note FROM jam_jury_scores WHERE jam_id = ? AND project_id = 'g1' AND judge_id = 'u_indep' AND criterion = 'Fun'").get(jid);
  assert.equal(stored.judge_id, 'u_indep');
  assert.equal(stored.entered_by, 'u_indep');
  assert.equal(stored.score, 5);
  assert.equal(stored.note, 'Sharp loop');

  // Reload judge view: sees only their own scores & rankings
  const afterSave = await h.call('GET', `/jams/${slug}/judge`, { user: 'u_indep', cookie: indepFresh });
  assert.equal(afterSave.status, 200);
  assert.equal(afterSave.body.my_scores.length, 2);
  assert.deepEqual(afterSave.body.my_scores.find((s) => s.project_id === 'g1').scores, { Fun: 5, Craft: 4 });
  assert.equal(afterSave.body.my_rankings.length, 1);
  assert.equal(afterSave.body.my_rankings[0].round, 2);
  assert.deepEqual(afterSave.body.my_rankings[0].order, ['g1', 'g2']);

  // Another independent judge sees NONE of u_indep's scores or rankings
  const otherCookie = h.addSession('u_other_judge', 'oth_tok', { mfaAt: nowMs, confirmedAt: nowMs });
  const otherView = await h.call('GET', `/jams/${slug}/judge`, { user: 'u_other_judge', cookie: otherCookie });
  assert.equal(otherView.status, 200);
  assert.deepEqual(otherView.body.my_scores, []);
  assert.deepEqual(otherView.body.my_rankings, []);

  // 9) Freezing cash-prize jam succeeds with 1 admin internal judge + 1 independent non-admin judge!
  const freeze = await aCall('POST', `/admin/jams/${jid}/freeze`, { force: true });
  assert.equal(freeze.status, 200);
  assert.equal(freeze.body.result.already_frozen, false);
  assert.equal(freeze.body.result.top_ranks[0].project_id, 'g1');
  assert.equal(freeze.body.result.awards_created, 1);

  // 10) After freeze, judge view shows frozen: true and write endpoints reject with 409 results_frozen
  const frozenView = await h.call('GET', `/jams/${slug}/judge`, { user: 'u_indep', cookie: indepFresh });
  assert.equal(frozenView.body.frozen, true);
  const fzScore = await h.call('POST', `/jams/${slug}/judge/scores`, { user: 'u_indep', cookie: indepFresh, body: { project_id: 'g1', scores: { Fun: 1, Craft: 1 } } });
  assert.equal(fzScore.status, 409);
  assert.equal(fzScore.body.code, 'results_frozen');
  const fzRank = await h.call('POST', `/jams/${slug}/judge/rankings`, { user: 'u_indep', cookie: indepFresh, body: { batch_id: 'finalists', order: ['g2', 'g1'] } });
  assert.equal(fzRank.status, 409);
  assert.equal(fzRank.body.code, 'results_frozen');
});

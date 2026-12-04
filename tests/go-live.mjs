// Publishing switches the live version: on the shared host (which serves whatever live_version names) the switch has
// to come before the health check, or a publish can never pass it; a game that then does not answer is put back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { switchLive } = await import('../src/go-live.ts');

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
  return { prepare: (q) => stmt(q), batch: async (l) => { for (const s of l) await s.run(); }, sql };
}
function setup() {
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, next_version, cover_key, created_at, updated_at, published_at) VALUES ('g1', 'u1', 'g', 'G', 'live', 30, 31, 32, 'c30', 0, 0, 111)").run();
  for (const n of [30, 31]) DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at, published_at, screenshot_key) VALUES ('g1', ?, 'verified', 0, ?, ?)").run(n, n === 30 ? 111 : null, 's' + n);
  const env = { DB };
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const v = DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g1' AND n = 31").get();
  const live = () => DB.sql.prepare("SELECT status, live_version, published_at, cover_key FROM projects WHERE id = 'g1'").get();
  const pub = () => DB.sql.prepare("SELECT published_at FROM versions WHERE project_id = 'g1' AND n = 31").get().published_at;
  return { env, p, v, live, pub };
}
// a stand-in for the shared host: it answers with whatever version the database says is live
const sharedHost = (s) => async (_env, _url, n) => (s.live().live_version === n ? { ok: true, detail: 'healthy' } : { ok: false, detail: `answers ${s.live().live_version}` });

test('shared host: the publish goes live (the switch comes before the health check)', async () => {
  const s = setup(); const order = [];
  const h = await switchLive(s.env, s.p, s.v, 'u', true, async (...a) => { order.push('health'); return sharedHost(s)(...a); }, async () => { order.push('before'); });
  assert.equal(h.ok, true);
  assert.equal(s.live().live_version, 31);
  assert.ok(s.pub() > 0);
  assert.deepEqual(order, ['before', 'health']);
});

test('shared host: a game that does not answer is put back as it was', async () => {
  const s = setup();
  const h = await switchLive(s.env, s.p, s.v, 'u', true, async () => ({ ok: false, detail: 'timeout' }));
  assert.equal(h.ok, false);
  assert.deepEqual({ ...s.live() }, { status: 'live', live_version: 30, published_at: 111, cover_key: 'c30' });
  assert.equal(s.pub(), null);
});

test('own Worker: nothing changes until the health check passes', async () => {
  const s = setup(); let seen = null;
  const h = await switchLive(s.env, s.p, s.v, 'u', false, async () => { seen = s.live().live_version; return { ok: true, detail: 'healthy' }; });
  assert.equal(h.ok, true); assert.equal(seen, 30); assert.equal(s.live().live_version, 31);
  const s2 = setup();
  const h2 = await switchLive(s2.env, s2.p, s2.v, 'u', false, async () => ({ ok: false, detail: 'timeout' }));
  assert.equal(h2.ok, false); assert.equal(s2.live().live_version, 30); assert.equal(s2.pub(), null);
});

test('the publish job uses it, with the host the game was deployed to', () => {
  const src = readFileSync(new URL('../src/pipeline.ts', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async function runPublish'));
  assert.match(body, /switchLive\(env, p, v, url, await onSharedHost\(env, p\.id, 'live'\), waitHealthy/);
  assert.doesNotMatch(body.slice(0, body.indexOf('\n}\n')), /UPDATE projects SET status = 'live'/);
});

test('a score or an ending is optional: the live version records it as a ranking signal, and a failed switch puts it back', async () => {
  const s = setup();
  const report = (soft) => JSON.stringify({ ok: true, checks: [{ id: 'score_or_end', ok: true, ...(soft ? { soft: true } : {}) }] });
  const flag = () => s.env.DB.sql.prepare("SELECT eng_outcome FROM projects WHERE id = 'g1'").get().eng_outcome;
  assert.equal((await switchLive(s.env, s.p, { ...s.v, report: report(false) }, 'u', true, sharedHost(s))).ok, true);
  assert.equal(flag(), 1, 'it reported a score');
  const s2 = setup();
  await switchLive(s2.env, s2.p, { ...s2.v, report: report(true) }, 'u', true, sharedHost(s2));
  assert.equal(s2.env.DB.sql.prepare("SELECT eng_outcome FROM projects WHERE id = 'g1'").get().eng_outcome, 0, 'a sandbox game goes live without one');
  const s3 = setup();
  await switchLive(s3.env, s3.p, { ...s3.v, report: report(false) }, 'u', true, async () => ({ ok: false, detail: 'timeout' }));
  assert.equal(s3.env.DB.sql.prepare("SELECT eng_outcome FROM projects WHERE id = 'g1'").get().eng_outcome, 0, 'put back');
});

// ---- Item 1 regressions: shared-host atomic rating/langs rollback, deferred report revival, concurrent admin/publish, MCP attempt wait ----

test('Item 1: shared-host health failure restores version, age, langs, hidden state and open reports identically', async () => {
  const { matureOfVersion } = await import('../src/mature.ts');
  const DB = d1();
  const v2Manifest = JSON.stringify({
    compat: { v: 1, declared: true, requirements: { devices: ['desktop', 'tablet', 'mobile'] } },
    meta: { v: 1, declared: ['content', 'languages'], meta: { content: { violence: 'fantasy' } }, rating: { age: 12, reasons: ['fantasy violence'] }, languages: { declared: true, languages: { default: 'en', supported: [{ code: 'en', interface: true, audio: false, subtitles: false }], follows_platform: false } }, detected: {} },
    controls: { v: 1, keys: [] },
  });
  const v3Manifest = JSON.stringify({
    compat: { v: 1, declared: true, requirements: { devices: ['desktop', 'tablet', 'mobile'] } },
    meta: { v: 1, declared: ['content', 'languages'], meta: { content: { fear: 'mild' } }, rating: { age: 7, reasons: ['mild fear'] }, languages: { declared: false, languages: { default: 'en', supported: [{ code: 'en', interface: true, audio: false, subtitles: false }], follows_platform: false } }, detected: {} },
    controls: { v: 1, keys: [] },
  });
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, next_version, cover_key, age, mature, langs, hidden_at, hidden_reason, created_at, updated_at, published_at) VALUES ('g1', 'u1', 'g', 'G', 'live', 2, 3, 4, 'c2', 12, '', 'en', 500, 'reports', 0, 0, 111)").run();
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, created_at, published_at, screenshot_key) VALUES ('g1', 2, 'verified', ?, 0, 111, 's2')").run(v2Manifest);
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, created_at, published_at, screenshot_key) VALUES ('g1', 3, 'verified', ?, 0, NULL, 's3')").run(v3Manifest);
  DB.sql.prepare("INSERT INTO game_reports (project_id, user_id, reason, detail, version, status, created_at) VALUES ('g1', 'p1', 'broken', 'crashes', 2, 'open', 400)").run();

  const env = { DB };
  const snapshotState = () => ({
    proj: { ...DB.sql.prepare("SELECT status, live_version, age, mature, langs, hidden_reason FROM projects WHERE id = 'g1'").get() },
    report: DB.sql.prepare("SELECT status FROM game_reports WHERE project_id = 'g1' AND user_id = 'p1'").get().status,
    supersededEvents: DB.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = 'g1' AND kind = 'reports_superseded'").get().n,
  });

  const before = snapshotState();
  assert.deepEqual(before, {
    proj: { status: 'live', live_version: 2, age: 12, mature: '', langs: 'en', hidden_reason: 'reports' },
    report: 'open',
    supersededEvents: 0,
  });

  let duringHealth = null;
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const v3 = DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g1' AND n = 3").get();
  const h = await switchLive(
    env,
    p,
    v3,
    'https://g.example',
    true,
    async () => {
      duringHealth = snapshotState();
      return { ok: false, detail: '503 health failed' };
    },
    () => matureOfVersion(env, v3),
    { attemptId: 'att-v3-fail' },
  );

  assert.equal(h.ok, false);
  // While probing v3, version/age/langs switched atomically, but reports and hidden_reason were NOT touched yet.
  assert.deepEqual(duringHealth, {
    proj: { status: 'live', live_version: 3, age: 7, mature: '', langs: '', hidden_reason: 'reports' },
    report: 'open',
    supersededEvents: 0,
  });
  // After health failure, EVERY field matches the pre-publish row exactly.
  assert.deepEqual(snapshotState(), before);
  assert.equal(DB.sql.prepare("SELECT published_at FROM versions WHERE project_id = 'g1' AND n = 3").get().published_at, null);
});

test('Item 1: admin report handling during health check and concurrent newer publish are preserved', async () => {
  const { matureOfVersion } = await import('../src/mature.ts');
  const { reviewReports } = await import('../src/store-quality.ts');

  // Case A: Admin upholds reports ('hide') while v3 health check is running -> v3 passes health -> game stays admin-hidden & reports stay upheld.
  const DB = d1();
  const m = (age, lang) => JSON.stringify({
    compat: { v: 1, declared: true, requirements: { devices: ['desktop'] } },
    meta: { v: 1, declared: ['content', 'languages'], meta: { content: {} }, rating: { age, reasons: [] }, languages: { declared: !!lang, languages: { default: lang || 'en', supported: [{ code: lang || 'en', interface: true, audio: false, subtitles: false }], follows_platform: false } }, detected: {} },
    controls: { v: 1, keys: [] },
  });
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, next_version, age, mature, langs, hidden_at, hidden_reason, created_at, updated_at, published_at) VALUES ('g1', 'u1', 'g', 'G', 'live', 2, 5, 12, '', 'en', 500, 'reports', 0, 0, 111)").run();
  for (const [n, age, lang] of [[2, 12, 'en'], [3, 7, ''], [4, 16, 'ja']]) {
    DB.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, created_at, published_at) VALUES ('g1', ?, 'verified', ?, 0, ?)").run(n, m(age, lang), n === 2 ? 111 : null);
  }
  DB.sql.prepare("INSERT INTO game_reports (project_id, user_id, reason, detail, version, status, created_at) VALUES ('g1', 'p1', 'broken', 'bug', 2, 'open', 400)").run();

  const env = { DB };
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const v3 = DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g1' AND n = 3").get();
  const h1 = await switchLive(
    env,
    p,
    v3,
    'u',
    true,
    async () => {
      await reviewReports(env, 'adm1', { id: 'g1', live_version: 2 }, 'hide', 600);
      return { ok: true, detail: 'healthy' };
    },
    () => matureOfVersion(env, v3),
    { attemptId: 'att-admin-hide' },
  );
  assert.equal(h1.ok, true);
  assert.equal(DB.sql.prepare("SELECT hidden_reason FROM projects WHERE id = 'g1'").get().hidden_reason, 'admin', 'admin hide decision preserved');
  assert.equal(DB.sql.prepare("SELECT status FROM game_reports WHERE project_id = 'g1' AND user_id = 'p1'").get().status, 'upheld', 'report stays upheld');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = 'g1' AND kind = 'reports_superseded'").get().n, 0, 'no spurious superseded event');

  // Case B: Another publish (v4) succeeds while v3 is probing -> v3 fails health -> conditional rollback does NOT clobber v4!
  const v4 = DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g1' AND n = 4").get();
  const pBefore = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const h2 = await switchLive(
    env,
    pBefore,
    v3,
    'u',
    true,
    async () => {
      const midP = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
      const r4 = await switchLive(env, midP, v4, 'u', true, async () => ({ ok: true, detail: 'v4 ok' }), () => matureOfVersion(env, v4), { attemptId: 'att-v4' });
      assert.equal(r4.ok, true);
      return { ok: false, detail: 'v3 slow fail' };
    },
    () => matureOfVersion(env, v3),
    { attemptId: 'att-v3-stale' },
  );
  assert.equal(h2.ok, false);
  assert.deepEqual(
    { ...DB.sql.prepare("SELECT status, live_version, age, langs, live_attempt FROM projects WHERE id = 'g1'").get() },
    { status: 'live', live_version: 4, age: 16, langs: 'ja', live_attempt: 'att-v4' },
  );
});

test('Item 1: MCP publish wait uses attempt terminal status, not transient live_version pointer', async () => {
  const { recordPipelineJob, updatePipelineJobStage, finishPipelineJob, waitForPublishJob } = await import('../src/pipeline-core.ts');
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, next_version, created_at, updated_at) VALUES ('g1', 'u1', 'g', 'G', 'live', 3, 4, 0, 0)").run();
  const env = { DB };
  const job = await recordPipelineJob(env, { id: 'pub-delayed', kind: 'publish', pid: 'g1', n: 3, origin: 'https://x', actor: 'mcp', mode: 'publish' });
  await updatePipelineJobStage(env, job.id, 'running', 'switching');
  // Even though projects.live_version is already 3 during shared-host health probe, waitForPublishJob stays in_progress until terminal state.
  let polls = 0;
  const stillRunning = await waitForPublishJob(env, job.id, 30, 10, async () => { polls++; await new Promise((r) => setTimeout(r, 15)); });
  assert.ok(polls >= 1);
  assert.equal(stillRunning.status, 'running');
  // Once health fails and pipeline marks the job failed, waiter sees failed with detail.
  await finishPipelineJob(env, job.id, 'failed', 'health timeout');
  const failed = await waitForPublishJob(env, job.id, 30, 10);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.detail, 'health timeout');
});

// ---- Item 3 regressions: durable pipeline queue, recovery across crash boundaries, no duplicate events, orphan reconciliation ----

function fakeDoStorage() {
  const map = new Map();
  let alarm = null;
  return {
    map,
    get: async (k) => map.has(k) ? structuredClone(map.get(k)) : undefined,
    put: async (k, v) => {
      if (typeof k === 'object' && k !== null) { for (const [ek, ev] of Object.entries(k)) map.set(ek, structuredClone(ev)); }
      else map.set(k, structuredClone(v));
    },
    delete: async (k) => map.delete(k),
    getAlarm: async () => alarm,
    setAlarm: async (t) => { alarm = t; },
    alarmTime: () => alarm,
  };
}

test('Item 3: interrupting after dequeue preserves active job in DO storage; new instance resumes and continues queue', async () => {
  const { startPipelineJob, runPipelineAlarm, getPipelineJob } = await import('../src/pipeline-core.ts');
  const DB = d1();
  const storage = fakeDoStorage();
  const env = { DB };

  const j1 = await startPipelineJob(storage, { id: 'job-1', kind: 'preview', pid: 'g1', n: 1, origin: 'https://x', actor: 'console' });
  const j2 = await startPipelineJob(storage, { id: 'job-2', kind: 'preview', pid: 'g1', n: 2, origin: 'https://x', actor: 'console' });
  assert.equal(storage.map.get('jobs').length, 2);

  // Instance 1 pops j1 into `active` and hangs on first DB read (simulating Workers DO eviction mid-execution).
  let releaseHung;
  const hungPromise = runPipelineAlarm(
    storage,
    env,
    async () => { await new Promise((r) => { releaseHung = r; }); return { ok: true }; },
    async (_j, e) => String(e),
  );
  // Wait a tick until Instance 1 has persisted `active` and reached executor.
  for (let i = 0; i < 50 && !releaseHung; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(releaseHung, 'Instance 1 entered executor');
  assert.equal(storage.map.get('active').id, j1.id, 'job-1 is durably persisted in active while running');
  assert.equal(storage.map.get('jobs').length, 1, 'job-2 remains queued');

  // Instance 2 takes over the SAME storage and calls alarm(): resumes job-1, finishes it, then runs job-2!
  const ran = [];
  await runPipelineAlarm(
    storage,
    env,
    async (ctx) => { ran.push(`${ctx.active.id}:a${ctx.active.attempts}`); return { ok: true, detail: 'verified' }; },
    async (_j, e) => String(e),
  );
  assert.deepEqual(ran, ['job-1:a2'], 'new instance resumed interrupted job-1');
  assert.equal((await getPipelineJob(env, j1.id)).status, 'succeeded');
  assert.equal(storage.map.has('active'), false, 'active cleared only after terminal state persisted');
  assert.equal(storage.map.get('jobs').length, 1, 'job-2 is ready for next alarm');

  // Next alarm runs job-2 cleanly.
  await runPipelineAlarm(
    storage,
    env,
    async (ctx) => { ran.push(`${ctx.active.id}:a${ctx.active.attempts}`); return { ok: true, detail: 'verified' }; },
    async (_j, e) => String(e),
  );
  assert.deepEqual(ran, ['job-1:a2', 'job-2:a1']);
  assert.equal((await getPipelineJob(env, j2.id)).status, 'succeeded');
  assert.equal(storage.map.get('jobs').length, 0);
});

test('Item 3: interrupt after switchLive before receipt resumes post-steps without duplicating events or notifications', async () => {
  const { startPipelineJob, runPipelineAlarm, getPipelineJob } = await import('../src/pipeline-core.ts');
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, next_version, created_at, updated_at) VALUES ('g1', 'u1', 'g', 'G', 'draft', NULL, 2, 0, 0)").run();
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at) VALUES ('g1', 1, 'verified', 0)").run();
  const storage = fakeDoStorage();
  const env = { DB };
  let switches = 0, notifications = 0, publishedEvents = 0;

  await startPipelineJob(storage, { id: 'pub-crash-after-switch', kind: 'publish', pid: 'g1', n: 1, origin: 'https://x', actor: 'mcp', mode: 'publish' });

  // Simulate Instance 1 succeeding switchLive and logging published event, then hanging right before finishing notifications/receipt.
  let releaseHung;
  const runPublishSim = async (ctx, hangBeforeNotify) => {
    if (ctx.active.stage !== 'switched' && ctx.active.stage !== 'finalizing') {
      await ctx.checkpoint({ stage: 'switching', firstRelease: true });
      switches++;
      await ctx.checkpoint({ stage: 'switched' });
    }
    await ctx.checkpoint({ stage: 'finalizing' });
    if (!ctx.hasStep('published_event')) {
      publishedEvents++;
      await ctx.markStep('published_event');
    }
    if (hangBeforeNotify) {
      await new Promise((r) => { releaseHung = r; });
    }
    if (ctx.active.firstRelease && !ctx.hasStep('followers_told')) {
      notifications++;
      await ctx.markStep('followers_told');
    }
    return { ok: true, detail: 'Version 1 is live' };
  };

  void runPipelineAlarm(storage, env, (ctx) => runPublishSim(ctx, true), async (_j, e) => String(e));
  for (let i = 0; i < 50 && !releaseHung; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(switches, 1);
  assert.equal(publishedEvents, 1);
  assert.equal(notifications, 0);
  assert.equal(storage.map.get('active').stage, 'finalizing');

  // Instance 2 resumes from the persisted stage & doneSteps: skips switch & published_event, sends notification once, finishes job!
  await runPipelineAlarm(storage, env, (ctx) => runPublishSim(ctx, false), async (_j, e) => String(e));
  assert.equal(switches, 1, 'switchLive was not re-executed');
  assert.equal(publishedEvents, 1, 'published event was not duplicated');
  assert.equal(notifications, 1, 'first-release notification fired exactly once');
  assert.equal((await getPipelineJob(env, 'pub-crash-after-switch')).status, 'succeeded');
  assert.equal(storage.map.has('active'), false);
});

test('Item 3: reconciler recovers versions written as queued before enqueue and stale pending pipeline_jobs', async () => {
  const { reconcilePipelineJobs, recordPipelineJob } = await import('../src/pipeline-core.ts');
  const DB = d1();
  // Project with v1 stuck in 'queued' (snapshot wrote D1, crashed before enqueue) and v2 stuck in 'Copying files' (interrupted mid-copy).
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, next_version, created_at, updated_at) VALUES ('g1', 'u1', 'g', 'G', 'draft', 3, 0, 0)").run();
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, stage, actor, created_at) VALUES ('g1', 1, 'queued', 'Queued', 'console', 1000)").run();
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, stage, actor, created_at) VALUES ('g1', 2, 'queued', 'Copying files', 'console', 1000)").run();
  // Also a publish job recorded in D1 that crashed before DO start().
  await recordPipelineJob({ DB }, { id: 'pub-orphan', kind: 'publish', pid: 'g1', n: 1, origin: 'https://x', actor: 'mcp', mode: 'publish' });
  DB.sql.prepare("UPDATE pipeline_jobs SET updated_at = 1000 WHERE id = 'pub-orphan'").run();

  const enqueued = [];
  const res = await reconcilePipelineJobs({ DB }, 'https://x', {
    minAgeMs: 1000,
    enqueueFn: async (job) => { enqueued.push(job); },
  });
  assert.equal(res.requeuedJobs, 1, 'stale publish job re-enqueued');
  assert.equal(res.requeuedVersions, 1, 'orphaned queued version re-enqueued');
  assert.equal(res.failedOrphans, 1, 'interrupted Copying files version marked failed');
  assert.ok(enqueued.some((j) => j.id === 'pub-orphan' && j.kind === 'publish'));
  assert.ok(enqueued.some((j) => j.kind === 'preview' && j.pid === 'g1' && j.n === 1));
  assert.equal(DB.sql.prepare("SELECT status FROM versions WHERE project_id = 'g1' AND n = 2").get().status, 'failed');
});

test('Item 17: default publish candidate scans past 20 main versions, ignores branches, keeps human-approved, and reports newest failure when none eligible', async () => {
  const { selectDefaultPublishVersion, getVersion, versionEligible } = await import('../src/projects.ts');
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, next_version, created_at, updated_at) VALUES ('p21', 'u1', 'p21', 'P21', 'draft', 25, 0, 0)").run();

  // Case 1: 21 main versions: v1 verified ok, v2..v21 failed -> default MUST pick v1 (not stop at LIMIT 20 and fall back to v21)
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, stage, report, actor, created_at) VALUES ('p21', 1, 'verified', 'Verified', '{\"ok\":true}', 'mcp', 1)").run();
  for (let n = 2; n <= 21; n++) {
    DB.sql.prepare("INSERT INTO versions (project_id, n, status, stage, report, actor, created_at) VALUES ('p21', ?, 'failed', 'Failed check', '{\"ok\":false}', 'mcp', ?)").run(n, n);
  }
  // Case 3: v22 is a verified BRANCH version -> MUST be ignored by main default candidate search!
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, stage, report, branch, actor, created_at) VALUES ('p21', 22, 'verified', 'Verified', '{\"ok\":true}', 'br_feat', 'mcp', 22)").run();

  const picked1 = await selectDefaultPublishVersion(DB, 'p21', true);
  assert.equal(picked1?.n, 1, 'scans past recent 20 main versions and selects eligible v1, ignoring branch v22');
  assert.equal(versionEligible(picked1, true).ok, true);

  // Also preserves human-approved eligibility path (v2 with human_ok=1, review='approved' -> preferred as newer than v1)
  DB.sql.prepare("UPDATE versions SET human_ok = 1, review = 'approved' WHERE project_id = 'p21' AND n = 2").run();
  const pickedHuman = await selectDefaultPublishVersion(DB, 'p21', true);
  assert.equal(pickedHuman?.n, 2, 'human-approved path remains eligible and chosen over older v1');

  // Case 4: Explicit version lookup returns exact requested version (e.g. v21 or branch v22)
  const explicit = await getVersion({ DB }, 'p21', 21);
  assert.equal(explicit?.n, 21);

  // Case 2: No eligible main version (v1 & v2 now failed too, only branch v22 verified) -> returns newest main v21 with its real failure reason
  DB.sql.prepare("UPDATE versions SET status = 'failed', report = '{\"ok\":false}', human_ok = 0, review = NULL WHERE project_id = 'p21' AND n IN (1, 2)").run();
  const pickedNone = await selectDefaultPublishVersion(DB, 'p21', true);
  assert.equal(pickedNone?.n, 21, 'falls back to newest main version (ignoring verified branch v22)');
  const elig = versionEligible(pickedNone, true);
  assert.equal(elig.ok, false);
  assert.match(elig.reason, /Version 21 has not passed verification/);
});

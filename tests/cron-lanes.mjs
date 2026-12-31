// Wave 2 PR-2C: Staggered 5-lane cron architecture, positive event.cron dispatch, Lane A strict serialization,
// and unified JOBS registry + timeout + 60m coalesced notifyAdmins failure alerts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

const rankings = await import('../src/rankings.ts');
const indexMod = await import('../src/index.ts');
const worker = indexMod.default;
const { dispatchScheduledCron } = indexMod;
const { JOBS, CRON_MINUTE, CRON_MONEY, CRON_AI, CRON_ANALYTICS, CRON_DAILY, runJob } = rankings;

const EXPECTED_CRONS = [
  '* * * * *',
  '*/10 * * * *',
  '4,14,24,34,44,54 * * * *',
  '7,17,27,37,47,57 * * * *',
  '17 3 * * *',
];

function stripJsonComments(src) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  const stmt = (q, args = []) => ({
    q, args,
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  const batch = async (list) => {
    const out = [];
    for (const s of list) out.push(await s.run());
    return out;
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

function makeEnv(db, extra = {}) {
  return {
    DB: db,
    FILES: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
      list: async () => ({ objects: [], truncated: false }),
    },
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    CREATOR_ORIGIN: 'https://creator.hearthcade.test',
    ADMIN_ORIGIN: 'https://admin.hearthcade.test',
    DEPLOY_DRIVER: 'local',
    ...extra,
  };
}

test('wrangler.jsonc triggers.crons matches exact 5 staggered crons and every JOBS entry is valid', () => {
  const wrangler = JSON.parse(stripJsonComments(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')));
  assert.deepEqual(wrangler.triggers.crons, EXPECTED_CRONS);

  const cronSet = new Set(wrangler.triggers.crons);
  const validLanes = new Set(['minute', 'money', 'ai', 'analytics', 'daily']);
  assert.equal(CRON_MINUTE, EXPECTED_CRONS[0]);
  assert.equal(CRON_MONEY, EXPECTED_CRONS[1]);
  assert.equal(CRON_AI, EXPECTED_CRONS[2]);
  assert.equal(CRON_ANALYTICS, EXPECTED_CRONS[3]);
  assert.equal(CRON_DAILY, EXPECTED_CRONS[4]);

  const seenJobs = new Set();
  for (const j of JOBS) {
    assert.ok(j.job && !seenJobs.has(j.job), `duplicate or empty job name: ${j.job}`);
    seenJobs.add(j.job);
    assert.ok(validLanes.has(j.lane), `${j.job} has valid lane: ${j.lane}`);
    assert.ok(cronSet.has(j.cron), `${j.job} cron ${j.cron} is registered in wrangler.jsonc`);
    assert.ok(Number.isFinite(j.timeoutMs) && j.timeoutMs > 0, `${j.job} has positive timeoutMs`);
  }
  assert.ok(JOBS.some((j) => j.job === 'ai triage' && j.lane === 'ai' && j.cron === CRON_AI));
});

test('dispatchScheduledCron uses positive switch(cron) with zero unregistered or missing jobs', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const start = src.indexOf('export async function dispatchScheduledCron');
  const end = src.indexOf('\nconst handler =', start);
  assert.ok(start > 0 && end > start, 'dispatchScheduledCron function located');
  const fnBody = src.slice(start, end);

  assert.match(fnBody, /switch\s*\(\s*cron\s*\)/);
  assert.doesNotMatch(fnBody, /event\.cron\s*[!=]==\s*MINUTE_CRON/);
  assert.doesNotMatch(fnBody, /event\.cron\s*!==\s*DAILY_CRON/);
  for (const sym of ['CRON_MINUTE', 'CRON_MONEY', 'CRON_AI', 'CRON_ANALYTICS', 'CRON_DAILY']) {
    assert.match(fnBody, new RegExp(`case\\s+${sym}\\s*:`));
  }

  const dispatched = [...fnBody.matchAll(/job\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.equal(new Set(dispatched).size, dispatched.length, 'each job appears once in dispatchScheduledCron');
  const registered = new Set(JOBS.map((j) => j.job));
  assert.deepEqual(
    dispatched.filter((j) => !registered.has(j)),
    [],
    'zero unregistered jobs in dispatchScheduledCron',
  );
  assert.deepEqual(
    [...registered].filter((j) => !dispatched.includes(j)),
    [],
    'every JOBS entry is dispatched in dispatchScheduledCron',
  );
});

test('positive event.cron dispatch executes disjoint lanes across all 5 triggers', async () => {
  const origFetch = globalThis.fetch;
  const origError = console.error;
  const origWarn = console.warn;
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  console.error = () => {};
  console.warn = () => {};
  try {
    const executedByCron = new Map();
    for (const cron of EXPECTED_CRONS) {
      const db = d1();
      const env = makeEnv(db);
      const pending = [];
      await worker.scheduled(
        { cron, scheduledTime: Date.now(), noRetry() {} },
        env,
        { waitUntil: (p) => pending.push(p), passThroughOnException() {} },
      );
      await Promise.all(pending);
      const ran = db.sql.prepare('SELECT job FROM job_runs ORDER BY rowid').all().map((r) => r.job);
      executedByCron.set(cron, ran);
      const expectedForCron = JOBS.filter((j) => j.cron === cron).map((j) => j.job);
      assert.deepEqual(ran, expectedForCron, `cron ${cron} ran exact lane jobs in order`);
    }

    // Prove strictly zero overlap across all 5 lanes
    const allRan = [];
    for (const [, jobs] of executedByCron) allRan.push(...jobs);
    assert.equal(new Set(allRan).size, allRan.length, 'zero job overlap across lanes');
    assert.equal(allRan.length, JOBS.length, 'all JOBS covered across the 5 lanes');
    assert.ok(executedByCron.get(CRON_AI).includes('ai triage'), 'ai triage runs in Lane B');

    // Unknown cron trigger executes zero jobs
    const dbUnknown = d1();
    await dispatchScheduledCron('0 0 * * *', makeEnv(dbUnknown));
    assert.equal(dbUnknown.sql.prepare('SELECT COUNT(*) AS n FROM job_runs').get().n, 0);
  } finally {
    globalThis.fetch = origFetch;
    console.error = origError;
    console.warn = origWarn;
  }
});

test('Lane A (*/10 * * * *) executes financial and outbox steps strictly serially with zero overlap', async () => {
  const db = d1();
  const basePrepare = db.prepare.bind(db);
  let activeJobWrites = 0;
  let maxConcurrent = 0;
  const completedOrder = [];
  const startedBeforePrevFinished = [];

  const origFetch = globalThis.fetch;
  const origError = console.error;
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  console.error = () => {};

  let insideJob = false;
  db.prepare = (q) => {
    const st = basePrepare(q);
    if (q.includes('INSERT INTO job_runs')) {
      const wrapJobRun = (target) => ({
        ...target,
        bind: (...a) => wrapJobRun(target.bind(...a)),
        run: async () => {
          const res = await target.run();
          // When runJob writes job_runs, the job body has finished.
          if (insideJob) {
            insideJob = false;
            activeJobWrites--;
          }
          const jobArg = target.args?.[0];
          if (jobArg) completedOrder.push(jobArg);
          return res;
        },
      });
      return wrapJobRun(st);
    }
    const wrapAsync = (fn) => async (...a) => {
      if (!insideJob && !q.includes('FROM settings')) {
        // Yield a microtask + short timer on the first DB call of a job to prove no next job overlaps
        insideJob = true;
        activeJobWrites++;
        if (activeJobWrites > maxConcurrent) maxConcurrent = activeJobWrites;
        if (activeJobWrites > 1) startedBeforePrevFinished.push(q.slice(0, 60));
        await new Promise((r) => setTimeout(r, 4));
      }
      return fn(...a);
    };
    return {
      bind: (...a) => {
        const bound = st.bind(...a);
        return {
          ...bound,
          first: wrapAsync(bound.first.bind(bound)),
          all: wrapAsync(bound.all.bind(bound)),
          run: wrapAsync(bound.run.bind(bound)),
        };
      },
      first: wrapAsync(st.first.bind(st)),
      all: wrapAsync(st.all.bind(st)),
      run: wrapAsync(st.run.bind(st)),
    };
  };

  try {
    const env = makeEnv(db);
    await dispatchScheduledCron(CRON_MONEY, env);
    const expectedMoney = JOBS.filter((j) => j.lane === 'money').map((j) => j.job);
    assert.deepEqual(completedOrder, expectedMoney, 'Lane A steps completed strictly in serialized order');
    assert.equal(maxConcurrent, 1, 'at most 1 Lane A job active at any instant');
    assert.deepEqual(startedBeforePrevFinished, [], 'no job started before previous finished');
    assert.ok(completedOrder.indexOf('stripe events') < completedOrder.indexOf('sale charges'));
    assert.ok(completedOrder.indexOf('sale charges') < completedOrder.indexOf('removal refunds'));
    assert.ok(completedOrder.indexOf('removal refunds') < completedOrder.indexOf('email outbox'));
    assert.ok(completedOrder.indexOf('email outbox') < completedOrder.indexOf('push outbox'));
  } finally {
    globalThis.fetch = origFetch;
    console.error = origError;
  }
});

test('runJob enforces timeoutMs, suppresses single minute-lane timeout blips, alerts on consecutive timeout or non-timeout errors, coalesces 60m alerts, and guards email outbox', async () => {
  const db = d1();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('adm1', 'ops@hearthcade.test', 'Ops', 'x', 'admin', 'active', 1)").run();
  const env = makeEnv(db);
  const origError = console.error;
  const origWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    // 1. First isolated timeout on a minute-lane job records job_runs error but suppresses alert noise
    let minuteEmailSendCalls = 0;
    const minuteEnv = makeEnv(db, {
      DEV_MAIL: '0',
      EMAIL: { send: async () => { minuteEmailSendCalls++; return { messageId: 'm_' + minuteEmailSendCalls }; } },
    });
    await runJob(minuteEnv, 'playing', () => new Promise(() => {}), 25);
    const row1 = db.sql.prepare("SELECT * FROM job_runs WHERE job = 'playing'").get();
    assert.equal(row1.runs, 1);
    assert.match(row1.last_error, /timed out after 25ms/);
    const alertsAfterSingleBlip = db.sql.prepare("SELECT * FROM email_outbox WHERE kind = 'cron_job_failure'").all();
    assert.equal(alertsAfterSingleBlip.length, 0, 'single transient minute-lane timeout must not page admins');

    // 2. Second consecutive timeout on the minute-lane job fires the alert (non-blocking: queued pending, no synchronous EMAIL.send)
    await runJob(minuteEnv, 'playing', () => new Promise(() => {}), 25);
    const row2 = db.sql.prepare("SELECT * FROM job_runs WHERE job = 'playing'").get();
    assert.equal(row2.runs, 2);

    // notifyAdmins sends one row per unique admin/support recipient (seeded support_email + active admin adm1 = 2)
    const expectedRecipients = 2;
    const alertsAfterConsecutive = db.sql.prepare("SELECT kind, recipient, dedupe_key, subject, status FROM email_outbox WHERE kind = 'cron_job_failure' ORDER BY rowid").all();
    assert.equal(alertsAfterConsecutive.length, expectedRecipients);
    assert.equal(new Set(alertsAfterConsecutive.map((r) => r.recipient)).size, expectedRecipients);
    assert.equal(minuteEmailSendCalls, 0, 'minute-lane alerts enqueue pending without blocking the sequential minute lane on SMTP I/O');
    for (const row of alertsAfterConsecutive) {
      assert.match(row.dedupe_key, /^cron:playing:timeout:/);
      assert.equal(row.status, 'pending');
    }

    // 3. Repeated failure with same (job, errorClass) inside 60m window is coalesced (deduped)
    await runJob(minuteEnv, 'playing', () => new Promise(() => {}), 25);
    const row3 = db.sql.prepare("SELECT * FROM job_runs WHERE job = 'playing'").get();
    assert.equal(row3.runs, 3);
    const alertsAfterRepeat = db.sql.prepare("SELECT kind, dedupe_key FROM email_outbox WHERE kind = 'cron_job_failure'").all();
    assert.equal(alertsAfterRepeat.length, expectedRecipients, 'repeated failure in 60m cooldown does not flood admin outbox');

    // 4. A healthy run resets consecutive-error state so a future isolated minute-lane timeout is suppressed again
    await runJob(minuteEnv, 'playing', async () => {});
    db.sql.prepare("DELETE FROM email_outbox WHERE kind = 'cron_job_failure'").run();
    await runJob(minuteEnv, 'playing', () => new Promise(() => {}), 25);
    assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE kind = 'cron_job_failure'").get().n, 0, 'single timeout after recovery is suppressed');

    // 5. Distinct non-timeout errorClass on minute-lane job alerts immediately on first failure
    await runJob(minuteEnv, 'playing', async () => { throw new Error('D1_ERROR: database is locked'); });
    const alertsAfterDistinct = db.sql.prepare("SELECT dedupe_key, subject FROM email_outbox WHERE kind = 'cron_job_failure' ORDER BY rowid").all();
    assert.equal(alertsAfterDistinct.length, expectedRecipients);
    for (const row of alertsAfterDistinct) {
      assert.match(row.dedupe_key, /^cron:playing:db_error:/);
    }

    // 6. Non-minute lane timeout (e.g. analytics lane 'picks') still alerts on the very first timeout
    await runJob(env, 'picks', () => new Promise(() => {}), 25);
    const picksAlerts = db.sql.prepare("SELECT dedupe_key FROM email_outbox WHERE dedupe_key LIKE 'cron:picks:timeout:%'").all();
    assert.equal(picksAlerts.length, expectedRecipients, 'non-minute lane timeout alerts on first occurrence');

    // 7. 'email outbox' failure is safely guarded (immediate: false, never throws or invokes EMAIL.send synchronously)
    let emailSendCalls = 0;
    const envWithFailingMail = makeEnv(db, {
      DEV_MAIL: '0',
      EMAIL: { send: async () => { emailSendCalls++; throw new Error('mail down'); } },
    });
    await runJob(envWithFailingMail, 'email outbox', async () => { throw new Error('fetch 502 bad gateway'); });
    const outboxJobRow = db.sql.prepare("SELECT * FROM job_runs WHERE job = 'email outbox'").get();
    assert.match(outboxJobRow.last_error, /502 bad gateway/);
    assert.equal(emailSendCalls, 0, 'email outbox failure queues alert with immediate=false without recursive EMAIL.send');
    const outboxAlerts = db.sql.prepare("SELECT dedupe_key, status FROM email_outbox WHERE dedupe_key LIKE 'cron:email outbox:%'").all();
    assert.equal(outboxAlerts.length, expectedRecipients, 'email outbox failure recorded in email_outbox for each recipient');
    assert.ok(outboxAlerts.every((r) => r.status === 'pending'));
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
});

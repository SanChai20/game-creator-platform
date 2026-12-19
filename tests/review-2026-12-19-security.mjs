// Regression tests for the E-zone review of 2026-12-19 (security, AI moderation, mail and push outboxes, cron lanes,
// risk signals, admin confirmation). Each test names the finding it covers.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { load, d1 } from './audit-harness.mjs';

globalThis.fetch = async (u) => { throw new Error('no network in tests (' + String(u?.url || u).slice(0, 80) + ')'); };

const M = await load('src/mail.ts');
const R = await load('src/rankings.ts');
const T = await load('src/ai-triage.ts');
const A = await load('src/ai.ts');
const S = await load('src/settings.ts');
const quiet = async (fn) => {
  const e = console.error, w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
};
const fineAnswers = (questions) => Object.fromEntries(Object.entries(questions).map(([id, q]) => {
  if (q.type === 'noul') return [id, { type: 'noul', noul: 0 }];
  const keys = Object.keys(q.criteria), first = keys[0];
  return [id, { type: 'choice', choice: first, confidence: 0.99, probabilities: Object.fromEntries(keys.map((k) => [k, k === first ? 0.99 : 0.001])) }];
}));
const mailEnv = (DB, extra = {}) => {
  const sent = [];
  return { sent, env: { DB, EMAIL: { send: async (m) => { sent.push(m); } }, PUBLIC_ORIGIN: 'https://hearthcade.test', ADMIN_ORIGIN: 'https://admin.hearthcade.test', SESSION_SECRET: 'x'.repeat(32), ...extra } };
};
const addAdmin = (DB, email = 'boss@x.io') => DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, status, role, created_at) VALUES ('u_admin', '${email}', 'Boss', '', 'active', 'admin', 1)`);

// ---- E1: the daily mail limit ------------------------------------------------------------------------------------------
test('E1: the ordinary daily mail limit never stops sign-in codes or money and security alerts, and admins hear at 70% and 100%', async () => {
  const DB = d1();
  addAdmin(DB);
  const { sent, env } = mailEnv(DB, { MAIL_DAILY_LIMIT: '20' });
  await quiet(async () => {
    let ok = 0;
    // 20 sign-up codes to strangers do not touch the ordinary allowance
    for (let i = 0; i < 20; i++) if (await M.sendMail(env, { to: `stranger${i}@mail.io`, subject: 'code', text: 'c', html: 'c' }, { priority: 'auth' })) ok++;
    assert.equal(ok, 20);
    // ordinary mail up to its limit
    for (let i = 0; i < 20; i++) assert.equal(await M.sendMail(env, { to: `p${i}@real.io`, subject: 'receipt', text: 't', html: 't' }, { priority: 'txn' }), true);
    assert.equal(await M.sendMail(env, { to: 'one-more@real.io', subject: 'receipt', text: 't', html: 't' }, { priority: 'txn' }), false, 'ordinary mail stops at the limit');
    assert.equal(await M.sendMail(env, { to: 'player@real.io', subject: 'Your sign-in code', text: 'c', html: 'c' }, { priority: 'auth' }), true, 'a sign-in code still goes out');
    assert.equal(await M.sendMail(env, { to: 'player@real.io', subject: 'New sign-in', text: 'c', html: 'c' }, { priority: 'security' }), true, 'security mail still goes out');
    // a money alert to admins is queued and delivered by the drain
    const before = sent.length;
    assert.ok(await M.notifyAdmins(env, { category: 'money', kind: 'payout_failed', subject: 'Payout failed', lines: ['x'], immediate: false }) > 0);
    await M.enqueueMail(env, { kind: 'notice', to: 'buyer@real.io', priority: 2, subject: 'ordinary', text: 't', html: 't' });
    await M.drainOutbox(env);
    const got = sent.slice(before).map((m) => m.subject);
    assert.ok(got.includes('Payout failed'), 'the money alert reached the admin');
    assert.ok(got.some((s) => /reached its daily limit/.test(s)), 'admins are told ordinary mail reached its limit');
    assert.ok(got.some((s) => /70% of its daily limit/.test(s)), 'admins are told at 70%');
    assert.ok(!got.includes('ordinary'), 'ordinary outbox mail waits');
    assert.equal(DB.sql.prepare("SELECT status FROM email_outbox WHERE recipient = 'buyer@real.io'").get().status, 'pending');
    // each threshold alerts once a day
    const alerts = () => DB.sql.prepare("SELECT COUNT(*) n, COUNT(DISTINCT subject) s FROM email_outbox WHERE kind = 'mail_quota_alert'").get();
    const first = { ...alerts() };
    assert.equal(first.s, 2);
    await M.sendMail(env, { to: 'again@real.io', subject: 'receipt', text: 't', html: 't' }, { priority: 'txn' });
    await M.drainOutbox(env);
    assert.deepEqual({ ...alerts() }, first);
  });
});

// ---- E3 / E4: clip screening -------------------------------------------------------------------------------------------
const clipEnv = (omni) => {
  const DB = d1();
  const calls = [];
  const AI = { run: async (model, input) => {
    calls.push({ model, videos: (input.videos || []).length });
    if (model.endsWith('clef-omni') && omni.down) throw new Error('3040: capacity temporarily exceeded');
    return { answers: fineAnswers(input.questions), usage: { prompt_tokens: 10 } };
  } };
  return { DB, calls, env: { DB, AI, SESSION_SECRET: 'x'.repeat(32), PUBLIC_ORIGIN: 'https://hearthcade.test' } };
};
const game = { id: 'p1', slug: 'g', title: 'Runner', tagline: '', description: '', age: null };
const video = new Uint8Array(2000).fill(7);
const clip = (n, user_id = 'u_player') => ({ id: 'c' + n, type: 'video/webm', bytes: 2000, ms: 5000, title: 'run ' + n, user_id });

test('E3: when the video model is down, a model that cannot see the clip does not clear it', async () => {
  const omni = { down: true };
  const { calls, env } = clipEnv(omni);
  const r = await quiet(() => T.screenUploadedClip(env, game, clip(1), video));
  assert.equal(r.verdict, 'review_pending');
  assert.equal(r.holdHidden, true);
  assert.equal(r.model, null);
  assert.ok(calls.every((c) => c.model.endsWith('clef-omni')), 'only a model that takes video was asked: ' + JSON.stringify(calls));
  omni.down = false;
  const ok = await quiet(() => T.screenUploadedClip(env, game, clip(2), video));
  assert.equal(ok.verdict, 'fine');
  assert.equal(ok.model, '@cf/cloudflare/clef-omni', 'the model that answered is recorded');
});

test('E4: clip screening charges the uploader and stops at the per-account share of the content-review pool', async () => {
  const { env } = clipEnv({ down: false });
  const pool = (await S.getSettings(env)).content_ai_daily;
  const cap = A.aiOwnerCap(pool);
  let fine = 0, held = 0;
  await quiet(async () => {
    for (let i = 0; i < cap + 5; i++) {
      const r = await T.screenUploadedClip(env, game, clip(i), video);
      if (r.verdict === 'fine') fine++; else if (r.verdict === 'review_pending') held++;
    }
  });
  assert.equal(fine, cap);
  assert.equal(held, 5);
  assert.equal(await A.aiBudget(env, 'content_review', 'u_creator'), true, 'a creator still has content-review budget');
  const anon = await quiet(() => T.screenUploadedClip(env, game, clip(999, null), video));
  assert.equal(anon.verdict, 'review_pending', 'an upload with no account is not screened on the shared pool');
});

// ---- E5: outbox rows stuck in 'sending' -------------------------------------------------------------------------------
test('E5: an email outbox row left in sending past its lease is sent again, and dead-lettered after the last attempt', async () => {
  const DB = d1();
  addAdmin(DB);
  let hang = true;
  const sent = [];
  const env = { DB, EMAIL: { send: async (m) => { if (hang) await new Promise(() => {}); sent.push(m); } }, PUBLIC_ORIGIN: 'https://hearthcade.test', ADMIN_ORIGIN: 'https://admin.hearthcade.test', SESSION_SECRET: 'x'.repeat(32) };
  await M.enqueueMail(env, { kind: 'refund_decided', to: 'buyer@real.io', subject: 'Your refund', text: 't', html: 't' });
  await quiet(() => R.runJob(env, 'email outbox', () => M.drainOutbox(env), 150));
  hang = false;
  const row = DB.sql.prepare("SELECT status, attempts, next_at FROM email_outbox WHERE kind = 'refund_decided'").get();
  assert.equal(row.status, 'sending');
  await M.drainOutbox(env);
  assert.equal(DB.sql.prepare("SELECT status FROM email_outbox WHERE kind = 'refund_decided'").get().status, 'sending', 'not taken back inside its lease');
  DB.sql.exec(`UPDATE email_outbox SET next_at = ${Date.now() - 1} WHERE kind = 'refund_decided'`);
  await M.drainOutbox(env);
  const after = DB.sql.prepare("SELECT status, attempts FROM email_outbox WHERE kind = 'refund_decided'").get();
  assert.deepEqual({ ...after }, { status: 'sent', attempts: 1 });
  assert.ok(sent.some((m) => m.to === 'buyer@real.io'));
  // a row stuck on its last attempt is dead-lettered and admins are told
  await M.enqueueMail(env, { kind: 'payout_notice', to: 'creator@real.io', subject: 'x', text: 't', html: 't' });
  DB.sql.exec(`UPDATE email_outbox SET status = 'sending', attempts = 7, next_at = ${Date.now() - 1} WHERE kind = 'payout_notice'`);
  await quiet(() => M.drainOutbox(env));
  assert.equal(DB.sql.prepare("SELECT status FROM email_outbox WHERE kind = 'payout_notice'").get().status, 'dead');
  assert.ok(DB.sql.prepare("SELECT COUNT(*) n FROM email_outbox WHERE kind = 'outbox_dead_alert'").get().n > 0);
});

test('E5: a push outbox batch left in sending past its lease goes back to pending', async () => {
  const P = await load('src/social.ts');
  const DB = d1();
  const env = { DB, SESSION_SECRET: 'x'.repeat(32) };
  const t = Date.now();
  DB.sql.prepare("INSERT INTO push_outbox (id, kind, project_id, payload_json, user_ids_json, status, attempts, next_at, created_at) VALUES ('pb1', 'new_game', 'p1', '{}', '[]', 'sending', 0, ?, ?)").run(t - 1, t - 3600_000);
  DB.sql.prepare("INSERT INTO push_outbox (id, kind, project_id, payload_json, user_ids_json, status, attempts, next_at, created_at) VALUES ('pb2', 'new_game', 'p1', '{}', '[]', 'sending', 0, ?, ?)").run(t + 600_000, t);
  await quiet(() => P.drainPushOutbox(env));
  const rows = Object.fromEntries(DB.sql.prepare('SELECT id, status, attempts FROM push_outbox').all().map((r) => [r.id, `${r.status}/${r.attempts}`]));
  assert.notEqual(rows.pb1, 'sending/0', 'the stuck batch was taken back');
  assert.equal(rows.pb2, 'sending/0', 'a batch inside its lease is left alone');
});

// ---- E6: the money lane -----------------------------------------------------------------------------------------------
test('E6: a money job past its timeout stops the money lane, and the next tick does not run beside it', async () => {
  const I = await load('src/index.ts');
  const DB = d1();
  const base = DB.prepare;
  let hung = false;
  DB.prepare = (q) => {
    const st = base(q);
    if (hung || /job_locks|job_runs|FROM settings|email_outbox|push_outbox|admin_alerts|users/i.test(q)) return st;
    hung = true; // the first query of the first money job never returns
    const never = () => new Promise(() => {});
    return { bind: () => ({ first: never, all: never, run: never }), first: never, all: never, run: never };
  };
  const env = { DB, FILES: { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [] }) }, SESSION_SECRET: 'x'.repeat(32), PUBLIC_ORIGIN: 'https://hearthcade.test', DEPLOY_DRIVER: 'local' };
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const run = quiet(() => I.dispatchScheduledCron(R.CRON_MONEY, env));
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    mock.timers.tick(125_000);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await run;
  } finally { mock.timers.reset(); }
  const ran = DB.sql.prepare('SELECT job FROM job_runs ORDER BY rowid').all().map((r) => r.job);
  assert.equal(ran[0], 'stripe events');
  assert.ok(!ran.includes('cash in transit'), 'no money job started beside the one still running: ' + ran.join(', '));
  assert.ok(ran.includes('email outbox') && ran.includes('push outbox'), 'the outboxes still ran');
  assert.ok(DB.sql.prepare("SELECT 1 FROM job_locks WHERE name = 'lane:money'").get(), 'the lane lease is left to run out');
  const n = ran.length;
  await quiet(() => I.dispatchScheduledCron(R.CRON_MONEY, env));
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM job_runs').get().n, n, 'the next tick skipped the lane while the lease stands');
  // after the lease runs out the lane runs again, in full, and releases it
  DB.sql.exec("UPDATE job_locks SET expires_at = 0 WHERE name = 'lane:money'");
  DB.sql.exec('DELETE FROM job_runs');
  await quiet(() => I.dispatchScheduledCron(R.CRON_MONEY, env));
  assert.ok(DB.sql.prepare('SELECT job FROM job_runs').all().some((r) => r.job === 'commission change'));
  assert.equal(DB.sql.prepare("SELECT COUNT(*) n FROM job_locks WHERE name = 'lane:money'").get().n, 0);
});

// ---- E2: platform-funded discounts --------------------------------------------------------------------------------------
test('E2: discounted sales to unrelated buyers who have not played 5 minutes, or who bought gifts, are not subsidy extraction', async () => {
  const Risk = await load('src/risk.ts');
  const { SETTING_DEFS } = await load('src/settings.ts');
  const St = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
  const DAY = 86400000, T0 = Date.UTC(2026, 11, 18, 12);
  let sn = 0;
  const sale = (o = {}) => ({ item: 'game', id: `s${++sn}`, project: 'g1', recipient: `b${sn}`, payer: `b${sn}`, price: 500, at: T0 - 2 * DAY, card: `c${sn}`, net: `net${sn}`, ua: `ua${sn}`, fraud: false, radar: null,
    refunded: false, disputed: false, gifted: false, counted: 0, flags: [], subsidy: 0, payerAgeH: 5000, playS: 3600, payerOther: true, payerCreator: false, ...o });
  const facts = (sales) => ({ creator: 'maker', at: T0, sales, ownCards: [], failures: [], ownPaymentFraud: [], sharedRecipient: [], sharedCard: [], closedRelink: [], closedRelinkSoft: [], paidTo: {}, earned: {}, tier2Approved: false, nameMismatches: 0,
    countries: { recipient: 'GB', declared: 'GB', signin: 'GB' }, sanctionedSignins: 0, content: [], platformGhostPercent: 5,
    lifetime: { firstSale: T0 - 200 * DAY, sales: 400, payers: 380, fraud: 0, delivered: 300, everRestricted: false }, prior: [] });
  const codes = (sales) => Risk.signalsFor(facts(sales), St).map((s) => s.code);
  const played = Array.from({ length: 40 }, () => sale({ subsidy: 150 }));
  assert.deepEqual(codes([...played.slice(3), ...Array.from({ length: 3 }, () => sale({ subsidy: 150, playS: 0 }))]), []);
  assert.deepEqual(codes([...played.slice(3), ...Array.from({ length: 3 }, () => sale({ subsidy: 150, gifted: true }))]), []);
  assert.deepEqual(codes(played.map((s) => ({ ...s, playS: 240 }))), [], 'a short game is not extraction');
  // still caught when the discounted buyers are linked to the creator
  assert.ok(codes([...played.slice(4), ...Array.from({ length: 4 }, () => sale({ subsidy: 150, playS: 0, flags: ['same_domain'] }))]).includes('subsidy_extraction'));
});

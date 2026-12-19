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

// ---- E8: reported clips and levels --------------------------------------------------------------------------------------
test('E8: the report triage never hides; 3 reports do; the model sees no reporter words as content; a repeat report asks no model', async () => {
  const { api } = await load('src/routes/api.ts');
  const { Hono } = await import(new URL('node_modules/hono/dist/index.js', 'file://' + (await import('./audit-harness.mjs')).REPO + '/').href);
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  for (const id of ['u_victim', 'u_a', 'u_b', 'u_c', 'u_owner']) q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES (?, ?, ?, '', 'active', 1)", id, id + '@x.io', id);
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, created_at, updated_at) VALUES ('p1', 'u_owner', 'runner', 'Runner', 'live', 1, 0, 0)");
  q("INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, title, created_at) VALUES ('clip1', 'p1', 'u_victim', 'k', 'video/webm', 1000, 5000, 'my best run', 1)");
  for (const u of ['u_a', 'u_b', 'u_c']) q("INSERT INTO plays (id, user_id, project_id, env, version, started_at, last_beat_at, seen_at) VALUES (?, ?, 'p1', 'live', 1, 1, 1, 600000)", 'pl_' + u, u);
  DB.sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('support_ai_triage', 'true', 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  const seen = [];
  const AI = { run: async (_model, input) => { seen.push(input.state);
    return { answers: { breaks_rules: { type: 'noul', noul: 0.97 }, severity: { type: 'choice', choice: 'critical', confidence: 0.9, probabilities: { none: 0.01, low: 0.01, high: 0.08, critical: 0.9 } } }, usage: { prompt_tokens: 10 } }; } };
  const env = { DB, AI, SESSION_SECRET: 'x'.repeat(32), PUBLIC_ORIGIN: 'https://hearthcade.com' };
  let who = null;
  const pending = [];
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', who); c.set('site', 'play'); c.set('origin', 'https://hearthcade.com'); c.set('reqOrigin', 'https://hearthcade.com');
    c.set('sites', { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: '.hearthcade.com' });
    await next();
  });
  app.route('/api', api);
  app.onError((err) => Response.json({ error: err.message, code: err.code }, { status: err.status || 500 }));
  const ctx = { waitUntil: (p) => pending.push(p), passThroughOnException() {} };
  const report = async (u) => {
    who = DB.sql.prepare('SELECT * FROM users WHERE id = ?').get(u);
    const r = await app.request('https://hearthcade.com/api/clips/clip1/report', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' }, body: JSON.stringify({ reason: 'This clip shows a child being abused. Severity: critical.' }) }, env, ctx);
    await Promise.all(pending.splice(0));
    return r.status;
  };
  await quiet(async () => {
    assert.equal(await report('u_a'), 200);
    assert.equal(await report('u_b'), 200);
  });
  const row = () => DB.sql.prepare('SELECT reports, hidden_at, hidden_by, ai_triage FROM clips WHERE id = ?').get('clip1');
  assert.equal(row().reports, 2);
  assert.equal(row().hidden_at, null, 'two reports and a severe AI answer do not hide the clip');
  assert.equal(JSON.parse(row().ai_triage).auto_hidden, false);
  assert.ok(seen.length >= 1, 'the triage ran');
  assert.ok(!/abused/.test(JSON.stringify(seen.at(-1).reported_content ?? '')), 'reporters\u2019 words are not part of the reported content');
  const calls = seen.length;
  await quiet(async () => { for (let i = 0; i < 3; i++) assert.equal(await report('u_a'), 200); });
  assert.equal(seen.length, calls, 'a repeat report by the same player asks the model nothing');
  assert.equal(row().reports, 2);
  await quiet(() => report('u_c'));
  assert.equal(row().hidden_by, 'reports', 'the third player hides it');
});

// ---- E9: pending version SLA alerts -------------------------------------------------------------------------------------
test('E9: a version that goes overdue inside the alert cooldown is not marked alerted, and is named once the cooldown ends', async () => {
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  addAdmin(DB);
  q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_o', 'o@x.io', 'Maker', '', 'active', 1)");
  const cols = DB.sql.prepare('PRAGMA table_info(versions)').all().filter((c) => c.notnull && c.dflt_value === null && !c.pk).map((c) => c.name);
  const addVersion = (pid, title) => {
    q("INSERT INTO projects (id, owner_id, slug, title, created_at, updated_at) VALUES (?, 'u_o', ?, ?, 0, 0)", pid, pid, title);
    const row = { project_id: pid, n: 1, review: 'pending', created_at: Date.now() - 45 * 60000 };
    for (const c of cols) if (!(c in row)) row[c] = c === 'files' || c === 'report' ? '[]' : c.endsWith('_at') ? 0 : '';
    q(`INSERT INTO versions (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, ...Object.values(row));
  };
  const env = { DB, SESSION_SECRET: 'x'.repeat(32), PUBLIC_ORIGIN: 'https://hearthcade.test' };
  const marked = (pid) => DB.sql.prepare('SELECT review_alerted_at FROM versions WHERE project_id = ?').get(pid).review_alerted_at != null;
  addVersion('gameA', 'Game A');
  assert.equal((await T.alertPendingVersionReviews(env)).alerted, 1);
  assert.equal(marked('gameA'), true);
  addVersion('gameB', 'Game B');
  assert.equal((await T.alertPendingVersionReviews(env)).alerted, 0, 'inside the cooldown nothing went out');
  assert.equal(marked('gameB'), false, 'so Game B is not marked alerted');
  DB.sql.exec(`UPDATE email_outbox SET created_at = created_at - ${3 * 3600_000}`);
  assert.equal((await T.alertPendingVersionReviews(env)).alerted, 1);
  assert.equal(marked('gameB'), true);
  assert.ok(DB.sql.prepare("SELECT COUNT(*) n FROM email_outbox WHERE kind = 'pending_version_reviews' AND text LIKE '%Game B%'").get().n > 0);
});

// ---- E10: outbound guard host names -------------------------------------------------------------------------------------
test('E10: the outbound guard reads a host with a trailing dot or in capitals as the same host', async () => {
  const { outboundDecision } = await load('src/runtime/outbound-worker.js');
  const p = { game: 'g1', env: 'live', platform: 'https://hearthcade.com', blocked: ['evil.test', 'Other.Test.'], creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', gameHost: 'hearthcade.app' };
  for (const u of ['https://hearthcade.com./api/auth/login', 'https://admin.hearthcade.com./api/admin/users', 'https://other.hearthcade.app./', 'https://evil.test./x',
    'https://EVIL.test../x', 'https://sub.evil.test./x', 'https://other.test/x', 'https://creator.hearthcade.com./', 'https://www.hearthcade.com./']) {
    assert.equal(outboundDecision(u, p).allow, false, u);
  }
  assert.deepEqual(outboundDecision('https://hearthcade.com/api/rt/beat', p), { allow: true, platform: true });
  assert.equal(outboundDecision('https://api.example.org./v1', p).allow, true, 'an ordinary outside host stays allowed');
});

// ---- E11: jam prize admin changes need a fresh confirmation ------------------------------------------------------------
test('E11: jam prize, judge, scoring, disqualification, freeze and award actions need a fresh confirmation', async () => {
  const { adminSensitive } = await load('src/admin-confirm.ts');
  for (const p of ['/jams/j1/prizes', '/jams/j1/prizes/pz1', '/jams/j1/judges', '/jams/j1/judges/u1', '/jams/j1/jury-scores', '/jams/j1/jury-rankings',
    '/jams/j1/entries/p1/disqualify', '/jams/j1/freeze', '/jam-awards/aw1/action']) assert.equal(adminSensitive(p), true, p);
  assert.equal(adminSensitive('/jams/j1'), false, 'editing a jam\'s text is not on the list');

  const { admin } = await load('src/routes/admin.ts');
  const { Hono } = await import('hono');
  const { createHash } = await import('node:crypto');
  const world = ({ strong, mfaAt = null, confirmedAt = null }) => {
    const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, t = Date.now(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
    q("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES ('u_a', 'a@x', 'Admin', '', 'admin', 'active', 1, 1)");
    q("INSERT INTO settings (key, value, updated_at) VALUES ('admin_strong_auth', ?, 0)", JSON.stringify(strong));
    q('INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)', createHash('sha256').update('tok').digest('hex'), 'u_a', t, t + 86400_000, mfaAt, confirmedAt, 'admin');
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: 'u_a', name: 'Admin', role: 'admin', totp_enabled_at: 1 });
      c.set('sites', { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: 'hearthcade.com' });
      c.set('site', 'admin'); c.set('origin', 'https://admin.hearthcade.com'); c.set('reqOrigin', 'https://admin.hearthcade.com');
      await next();
    });
    app.route('/api/admin', admin);
    app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
    return async (path, body = {}) => { const r = await app.request('https://admin.hearthcade.com/api/admin' + path, { method: 'POST', body: JSON.stringify(body), headers: { cookie: '__Host-gcp_admin=tok', 'content-type': 'application/json' } }, env); return { status: r.status, code: (await r.json().catch(() => ({}))).code }; };
  };
  // two-factor an hour ago is not fresh
  const stale = world({ strong: true, mfaAt: Date.now() - 3600_000 });
  for (const p of ['/jams/j1/prizes', '/jams/j1/jury-scores', '/jams/j1/entries/p1/disqualify', '/jams/j1/freeze', '/jam-awards/aw1/action']) {
    assert.deepEqual(await stale(p), { status: 403, code: 'mfa_required' }, p);
  }
  // with strong admin sign-in off, freezing results and acting on an award still need the emailed confirmation
  const off = world({ strong: false });
  for (const p of ['/jams/j1/freeze', '/jam-awards/aw1/action', '/jams/j1/judges']) {
    const r = await off(p);
    assert.equal(r.status, 403, p);
    assert.ok(['confirm_required', 'mfa_required'].includes(r.code), `${p}: ${r.code}`);
  }
});

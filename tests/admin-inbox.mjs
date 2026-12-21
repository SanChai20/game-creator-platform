// The admin console's to-do counts and notifications (src/admin-inbox.ts): every queue's query runs on the real schema,
// admin emails are kept as console alerts with a per-admin unread mark, and queues without an email of their own are
// announced once per new item. In-memory SQLite with every migration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, d1 } from './audit-harness.mjs';

const I = await load('src/admin-inbox.ts');
const M = await load('src/mail.ts');
const { getSettings } = await load('src/settings.ts');

async function world() {
  const DB = d1();
  const env = { DB, DEV_MAIL: '1', DEPLOY_DRIVER: 'local', SESSION_SECRET: 'x', PUBLIC_ORIGIN: 'https://play.example.test', ADMIN_ORIGIN: 'https://admin.example.test' };
  await getSettings(env, true);
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('adm1', 'ops@example.test', 'Ops', 'x', 'admin', 'active', 1), ('adm2', 'ops2@example.test', 'Ops 2', 'x', 'admin', 'active', 1), ('u1', 'p@example.test', 'P', 'x', 'user', 'active', 1)").run();
  return { DB, env };
}

test('every queue query runs on the schema', async () => {
  const { DB } = await world();
  for (const q of I.QUEUES) {
    assert.doesNotThrow(() => DB.sql.prepare(`SELECT k, at FROM (${q.sql}) ORDER BY at LIMIT 5`).all(), `queue ${q.key}`);
  }
  assert.equal(new Set(I.QUEUES.map((q) => q.key)).size, I.QUEUES.length, 'queue keys are unique');
});

test('attention counts waiting items per queue and per tab', async () => {
  const { DB, env } = await world();
  DB.sql.prepare("INSERT INTO support_tickets (id, user_id, site, source, topic, subject, status, lang, context, last_from, created_at, updated_at) VALUES ('t1', 'u1', 'play', 'form', 'other', 'Help', 'open', 'en', '{}', 'user', 5, 5), ('t2', 'u1', 'play', 'form', 'other', 'Done', 'closed', 'en', '{}', 'user', 6, 6)").run();
  DB.sql.prepare("INSERT INTO social_reports (id, reporter_id, target_id, reason, context, created_at) VALUES ('r1', 'u1', 'adm1', 'spam', '{}', 7), ('r2', 'u1', 'adm1', 'spam', '{\"kind\":\"jam_report\"}', 8)").run();
  const a = await I.attention(env);
  const by = Object.fromEntries(a.queues.map((q) => [q.key, q.n]));
  assert.equal(by.support, 1);
  assert.equal(by.players, 1, 'a jam report is not a player report');
  assert.equal(by.jam_reports, 1);
  assert.equal(a.tabs.helpdesk, 1);
  assert.equal(a.tabs.reports, 2);
  assert.equal(a.total, 3);
});

test('admin emails are kept as alerts, unread per admin, deduped like the email', async () => {
  const { env } = await world();
  await M.notifyAdmins(env, { category: 'support', kind: 'support_new', subject: 'Support request: help', lines: ['hello'], link: { href: 'https://admin.example.test/helpdesk?ticket=t1', label: 'Answer' }, dedupeKey: 'support_new:t1', cooldownMs: 60_000 });
  await M.notifyAdmins(env, { category: 'support', kind: 'support_new', subject: 'Support request: help', lines: ['hello'], dedupeKey: 'support_new:t1', cooldownMs: 60_000 });
  await M.moneyAlertMail(env, 'a dispute inquiry needs a response', ['Sale x']);
  let r = await I.alertsFor(env, 'adm1', { limit: 10, offset: 0 });
  assert.equal(r.total, 2, 'the repeat inside the cooldown is dropped');
  assert.equal(r.unread, 2);
  assert.equal(r.alerts.find((x) => x.kind === 'support_new').link, 'https://admin.example.test/helpdesk?ticket=t1');
  await I.markRead(env, 'adm1', [r.alerts[0].id]);
  r = await I.alertsFor(env, 'adm1', { limit: 10, offset: 0 });
  assert.equal(r.unread, 1);
  assert.equal((await I.alertsFor(env, 'adm2', { limit: 10, offset: 0 })).unread, 2, 'read marks are per admin');
  assert.equal((await I.alertsFor(env, 'adm1', { limit: 10, offset: 0, unread: true })).alerts.length, 1);
  await I.markRead(env, 'adm1', null);
  assert.equal((await I.alertsFor(env, 'adm1', { limit: 10, offset: 0 })).unread, 0);
});

test('queues without their own email are announced once per new item', async () => {
  const { DB, env } = await world();
  const sent = [];
  const notify = async (e, o) => { sent.push(o); return M.notifyAdmins(e, o); };
  DB.sql.prepare("INSERT INTO social_reports (id, reporter_id, target_id, reason, context, created_at) VALUES ('r1', 'u1', 'adm1', 'spam', '{}', 7)").run();
  await I.announceQueues(env, notify, 'https://admin.example.test');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'queue_players');
  assert.equal(sent[0].link.href, 'https://admin.example.test/reports?view=players');
  await I.announceQueues(env, notify, 'https://admin.example.test');
  assert.equal(sent.length, 1, 'the same waiting item is not announced again');
  DB.sql.prepare("INSERT INTO social_reports (id, reporter_id, target_id, reason, context, created_at) VALUES ('r2', 'u1', 'adm1', 'spam', '{}', 9)").run();
  await I.announceQueues(env, notify, 'https://admin.example.test');
  assert.equal(sent.length, 2);
  assert.match(sent[1].lines[0], /^1 new item .*\(2 waiting in all\)/);
  const r = await I.alertsFor(env, 'adm1', { limit: 10, offset: 0 });
  assert.equal(r.alerts.filter((x) => x.kind === 'queue_players').length, 2, 'each announcement shows in the console');
  const mails = DB.sql.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE kind = 'queue_players'").get();
  assert.ok(mails.n >= 2, 'and is emailed to the admins');
  assert.ok(I.QUEUES.filter((q) => !q.mailed).every((q) => q.key), 'announced queues are named');
});

test('old alerts are pruned with their read marks', async () => {
  const { DB, env } = await world();
  await I.recordAlert(env, { category: 'ai', kind: 'x', subject: 'old', lines: [] }, 1000);
  await I.recordAlert(env, { category: 'ai', kind: 'x', subject: 'new', lines: [] }, I.ALERT_KEEP_MS + 5000);
  await I.markRead(env, 'adm1', null);
  await I.pruneAlerts(env, I.ALERT_KEEP_MS + 2000);
  assert.deepEqual(DB.sql.prepare('SELECT subject FROM admin_alerts').all().map((r) => r.subject), ['new']);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM admin_alert_reads').get().n, 1);
});

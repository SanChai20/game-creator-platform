// The admin console's to-do list and notifications.
//
// Two things reach an admin:
//  - QUEUES: everything that waits for a person (a release review, a dispute, a support request, a report …), counted
//    live from the tables that hold it. The console shows the counts on the sidebar, the page tabs and the overview.
//  - alerts (admin_alerts): every admin email (src/mail.ts notifyAdmins) is also kept here, with an unread mark per admin.
//
// Some queues already email the admins the moment an item arrives (support, refunds, disputes, copyright, risk,
// sanctions, shelf requests). The others are announced by `announceQueues` (cron, lane B): each new waiting item once,
// by email and in the console, so nothing waits unseen.
import type { Env } from './env';
import { now, rid } from './util';

export type AdminTab = 'games' | 'money' | 'risk' | 'reports' | 'helpdesk' | 'jams';
export interface AdminQueue {
  key: string;
  tab: AdminTab;
  /** the tab's section that holds it (the ?view= of the admin page) */
  view: string;
  label: string;
  label_zh: string;
  /** true when the queue's own code emails the admins as each item arrives; false: announceQueues does it */
  mailed: boolean;
  /** one row per waiting item: k (a stable key), at (when it started waiting) */
  sql: string;
}

const CAP = 500;
const JAM = `context LIKE '%"kind":"jam_report"%'`;

/** Every queue that waits for an admin, in the order the overview lists them (most urgent kinds first). */
export const QUEUES: AdminQueue[] = [
  { key: 'cases', tab: 'money', view: 'cases', label: 'Disputes and purchase help', label_zh: '纠纷与购买求助', mailed: true,
    sql: "SELECT id AS k, COALESCE(escalated_at, updated_at) AS at FROM purchase_cases WHERE status = 'escalated'" },
  { key: 'refunds', tab: 'money', view: 'refunds', label: 'Refunds to decide', label_zh: '待审批退款', mailed: true,
    sql: "SELECT id AS k, created_at AS at FROM refund_requests WHERE status = 'pending'" },
  // prizes whose winner has everything in place, and payments an admin started and has not closed
  { key: 'prizes', tab: 'money', view: 'prizes', label: 'Prizes to pay', label_zh: '待付款的奖金', mailed: false,
    sql: "SELECT id AS k, pay_ready_at AS at FROM jam_awards WHERE kind = 'cash_gbp' AND status = 'checking' AND pay_ready_at IS NOT NULL UNION SELECT award_id, started_at FROM jam_prize_payments p WHERE status = 'paying' AND NOT EXISTS (SELECT 1 FROM jam_awards a WHERE a.id = p.award_id AND a.status = 'checking' AND a.pay_ready_at IS NOT NULL)" },
  { key: 'failed_refunds', tab: 'money', view: 'payouts', label: 'Failed refunds', label_zh: '失败的退款', mailed: true,
    sql: 'SELECT id AS k, failed_at AS at FROM stripe_refunds WHERE failed_at IS NOT NULL AND resolved_at IS NULL' },
  { key: 'payouts', tab: 'money', view: 'payouts', label: 'Withdrawals with an unknown outcome', label_zh: '结果未知的提现', mailed: true,
    sql: "SELECT id AS k, updated_at AS at FROM payouts WHERE status = 'unknown'" },
  { key: 'settlement', tab: 'money', view: 'payouts', label: 'Sales held for a settlement problem', label_zh: '结算异常被暂扣的销售', mailed: true,
    sql: "SELECT 'g:' || id AS k, created_at AS at FROM purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%' UNION ALL SELECT 's:' || id, created_at FROM skill_purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%'" },
  { key: 'identity', tab: 'money', view: 'payouts', label: 'Identity checks to review', label_zh: '待复核的身份验证', mailed: true,
    sql: "SELECT session_id AS k, updated_at AS at FROM identity_checks WHERE status = 'review'" },
  { key: 'sanctions', tab: 'money', view: 'sanctions', label: 'Sanctions matches to review', label_zh: '待复核的制裁名单匹配', mailed: true,
    sql: "SELECT id AS k, created_at AS at FROM sanctions_hits WHERE status = 'open' AND level = 'review'" },
  { key: 'risk', tab: 'risk', view: 'cases', label: 'Risk cases and appeals', label_zh: '风控案件与申诉', mailed: true,
    sql: "SELECT 'c:' || creator_id AS k, level_since AS at FROM risk_cases WHERE level >= 1 UNION ALL SELECT 'a:' || id, created_at FROM risk_appeals WHERE status = 'open'" },
  { key: 'support', tab: 'helpdesk', view: 'requests', label: 'Support requests', label_zh: '客服请求', mailed: true,
    sql: "SELECT id AS k, updated_at AS at FROM support_tickets WHERE status = 'open'" },
  { key: 'copyright', tab: 'reports', view: 'copyright', label: 'Copyright notices', label_zh: '版权通知', mailed: true,
    sql: "SELECT id AS k, created_at AS at FROM copyright_notices WHERE status = 'received' OR (kind = 'notice' AND status = 'countered')" },
  { key: 'reviews', tab: 'games', view: 'reviews', label: 'Versions to review before release', label_zh: '发布前待审核的版本', mailed: false,
    sql: "SELECT project_id || ':' || n AS k, created_at AS at FROM versions WHERE review = 'pending' OR orig_review = 'pending'" },
  { key: 'shelf', tab: 'games', view: 'shelf', label: 'Requests to join the main store', label_zh: '申请进入主商店', mailed: true,
    sql: "SELECT id AS k, created_at AS at FROM shelf_requests WHERE status = 'pending'" },
  { key: 'storage', tab: 'games', view: 'storage', label: 'Storage requests', label_zh: '存储空间申请', mailed: false,
    sql: "SELECT id AS k, created_at AS at FROM storage_requests WHERE status = 'pending'" },
  { key: 'game_reports', tab: 'reports', view: 'games', label: 'Reported games', label_zh: '被举报的游戏', mailed: false,
    sql: "SELECT project_id AS k, MIN(created_at) AS at FROM game_reports WHERE status = 'open' GROUP BY project_id" },
  { key: 'players', tab: 'reports', view: 'players', label: 'Reported players', label_zh: '被举报的玩家', mailed: false,
    sql: `SELECT id AS k, created_at AS at FROM social_reports WHERE status = 'open' AND NOT (${JAM})` },
  { key: 'jam_reports', tab: 'reports', view: 'events', label: 'Event reports', label_zh: '活动举报', mailed: false,
    sql: `SELECT id AS k, created_at AS at FROM social_reports WHERE status = 'open' AND ${JAM}` },
];

export interface QueueCount { key: string; tab: AdminTab; view: string; label: string; label_zh: string; n: number; oldest: number | null }

async function waiting(env: Env, q: AdminQueue): Promise<{ k: string; at: number | null }[]> {
  // a table a deployment does not have yet must not take the whole list down
  return (await env.DB.prepare(`SELECT k, at FROM (${q.sql}) ORDER BY at LIMIT ${CAP}`).all<{ k: string; at: number | null }>()
    .catch((e) => { console.error('admin queue failed', q.key, String(e)); return { results: [] }; })).results;
}

/** What waits for an admin now: each queue's count and oldest item, and the totals per admin tab. */
export async function attention(env: Env): Promise<{ queues: QueueCount[]; tabs: Record<string, number>; total: number }> {
  const rows = await Promise.all(QUEUES.map((q) => waiting(env, q)));
  const queues = QUEUES.map((q, i) => ({ key: q.key, tab: q.tab, view: q.view, label: q.label, label_zh: q.label_zh, n: rows[i].length, oldest: rows[i][0]?.at ?? null }));
  const tabs: Record<string, number> = {};
  for (const q of queues) tabs[q.tab] = (tabs[q.tab] || 0) + q.n;
  return { queues, tabs, total: queues.reduce((s, q) => s + q.n, 0) };
}

// ---- alerts ---------------------------------------------------------------------------------------------------------
export interface AlertInput { category: string; kind: string; subject: string; lines: string[]; link?: string | { href: string; label: string }; dedupeKey?: string; cooldownMs?: number }

/** Keeps an admin alert for the console. With a dedupe key, a second alert inside the cooldown is dropped (as the
 *  email is). Never throws: the email still goes when this fails. */
export async function recordAlert(env: Env, a: AlertInput, at = now()): Promise<string | null> {
  if (!env.DB) return null;
  try {
    if (a.dedupeKey) {
      const since = at - Math.max(0, a.cooldownMs ?? 0);
      const dup = await env.DB.prepare('SELECT id FROM admin_alerts WHERE dedupe_key = ? AND created_at >= ? LIMIT 1').bind(a.dedupeKey, a.cooldownMs ? since : 0).first<{ id: string }>();
      if (dup) return null;
    }
    const link = typeof a.link === 'string' ? { href: a.link, label: '' } : a.link;
    const id = 'aa_' + rid(16);
    await env.DB.prepare('INSERT INTO admin_alerts (id, category, kind, subject, body, link, link_label, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, a.category, a.kind, a.subject.slice(0, 300), a.lines.join('\n\n').slice(0, 4000), link?.href || null, link?.label || null, a.dedupeKey || null, at).run();
    return id;
  } catch (e) {
    console.error('admin alert not kept', a.kind, String(e));
    return null;
  }
}

/** One admin's alerts, newest first, each with whether they read it, and how many they have not read. */
export async function alertsFor(env: Env, userId: string, opts: { limit: number; offset: number; unread?: boolean }) {
  const where = opts.unread ? 'WHERE r.alert_id IS NULL' : '';
  const join = 'FROM admin_alerts a LEFT JOIN admin_alert_reads r ON r.alert_id = a.id AND r.user_id = ?1';
  const [rows, tot, unread] = await Promise.all([
    env.DB.prepare(`SELECT a.id, a.category, a.kind, a.subject, a.body, a.link, a.link_label, a.created_at, r.read_at ${join} ${where} ORDER BY a.created_at DESC, a.id DESC LIMIT ?2 OFFSET ?3`).bind(userId, opts.limit, opts.offset).all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT COUNT(*) AS n ${join} ${where}`).bind(userId).first<{ n: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n ${join} WHERE r.alert_id IS NULL`).bind(userId).first<{ n: number }>(),
  ]);
  return { alerts: rows.results.map(({ read_at, ...a }) => ({ ...a, read: read_at != null })), total: tot?.n || 0, unread: unread?.n || 0 };
}

/** Marks these alerts read for one admin (ids null: every alert). */
export async function markRead(env: Env, userId: string, ids: string[] | null, at = now()): Promise<void> {
  if (ids === null) {
    await env.DB.prepare('INSERT OR IGNORE INTO admin_alert_reads (user_id, alert_id, read_at) SELECT ?1, id, ?2 FROM admin_alerts').bind(userId, at).run();
    return;
  }
  const list = [...new Set(ids.map(String))].slice(0, 200);
  if (!list.length) return;
  await env.DB.prepare('INSERT OR IGNORE INTO admin_alert_reads (user_id, alert_id, read_at) SELECT ?1, id, ?2 FROM admin_alerts WHERE id IN (SELECT value FROM json_each(?3))').bind(userId, at, JSON.stringify(list)).run();
}

/** Alerts older than this are dropped by the daily cleanup, with their read marks. */
export const ALERT_KEEP_MS = 90 * 86400000;
export async function pruneAlerts(env: Env, at = now()): Promise<void> {
  const before = at - ALERT_KEEP_MS;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM admin_alert_reads WHERE alert_id IN (SELECT id FROM admin_alerts WHERE created_at < ?)').bind(before),
    env.DB.prepare('DELETE FROM admin_alerts WHERE created_at < ?').bind(before),
  ]);
}

// ---- announcing the queues that have no email of their own -----------------------------------------------------------
const PATH: Record<AdminTab, string> = { games: '/games', money: '/money', risk: '/risk', reports: '/reports', helpdesk: '/helpdesk', jams: '/admin/jams' };
export const queuePath = (q: Pick<AdminQueue, 'tab' | 'view'>) => `${PATH[q.tab]}?view=${q.view}`;

/** For each queue whose own code does not email the admins: the items that started waiting since the last run are
 *  announced once (one email and one console alert per queue and run, naming how many). `notify` is notifyAdmins. */
export async function announceQueues(env: Env, notify: (env: Env, o: { category: 'safety' | 'support'; kind: string; subject: string; lines: string[]; link: { href: string; label: string }; dedupeKey: string }) => Promise<number>, adminOrigin: string, at = now()): Promise<{ announced: string[] }> {
  const announced: string[] = [];
  for (const q of QUEUES.filter((x) => !x.mailed)) {
    const rows = await waiting(env, q);
    const mark = await env.DB.prepare('SELECT seen FROM admin_queue_marks WHERE queue = ?').bind(q.key).first<{ seen: string }>();
    let seen: string[] = [];
    try { seen = mark ? JSON.parse(mark.seen) : []; } catch { seen = []; }
    const before = new Set(seen), fresh = rows.filter((r) => !before.has(String(r.k)));
    const keys = rows.map((r) => String(r.k));
    // write the mark first: a mail that fails is not sent again every ten minutes (the console still counts the item)
    await env.DB.prepare('INSERT INTO admin_queue_marks (queue, seen, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT (queue) DO UPDATE SET seen = ?2, updated_at = ?3').bind(q.key, JSON.stringify(keys), at).run();
    if (!fresh.length) continue;
    announced.push(q.key);
    const subject = `${fresh.length} new: ${q.label.toLowerCase()}`;
    await notify(env, {
      category: q.key === 'players' || q.key === 'jam_reports' || q.key === 'game_reports' ? 'safety' : 'support',
      kind: `queue_${q.key}`,
      subject,
      lines: [`${fresh.length} new item${fresh.length > 1 ? 's' : ''} waiting in ${q.label.toLowerCase()} (${rows.length} waiting in all).`, 'Open the admin console to handle them.'],
      link: { href: `${adminOrigin}${queuePath(q)}`, label: `Open Admin, ${q.label}` },
      dedupeKey: `queue_${q.key}:${fresh.map((r) => r.k).sort().join(',').slice(0, 200)}`,
    }).catch((e) => { console.error('queue announcement failed', q.key, String(e)); return 0; });
  }
  return { announced };
}

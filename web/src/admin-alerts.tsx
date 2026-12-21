// The admin console's to-do counts and notifications (src/admin-inbox.ts, GET /api/admin/attention). One read every
// minute while the tab is visible, shared by the sidebar counts, the bell in the top bar, the page tabs and the overview.
// Loaded on the admin site only (the shell imports it lazily), so the other sites never download it.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ago, api, getLang, Link, navigate, onApiWrite, t } from './lib';
import { Icon } from './ui';
import './admin-alerts.css';

export interface QueueCount { key: string; tab: string; view: string; label: string; label_zh: string; n: number; oldest: number | null }
export interface AdminAlert { id: string; category: string; kind: string; subject: string; body: string; link: string | null; link_label: string | null; created_at: number; read: boolean }
export interface Attention { queues: QueueCount[]; tabs: Record<string, number>; total: number; alerts: AdminAlert[]; unread: number }

const POLL_MS = 60_000;
let state: Attention | null = null;
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null, users = 0, inFlight = false;
const set = (a: Attention | null) => { if (JSON.stringify(a) === JSON.stringify(state)) return; state = a; subs.forEach((f) => f()); };

/** Reads the counts again now (after an admin decided something, or read a notification). */
export async function refreshAttention() {
  if (inFlight) return;
  inFlight = true;
  // confirmed: a session still to confirm with two-factor gets no dialog from the background read (the page asks)
  try { set(await api<Attention>('/admin/attention', { confirmed: true })); }
  catch { /* signed out, not confirmed yet or offline: keep what we had */ }
  finally { inFlight = false; }
}
const onVisible = () => { if (document.visibilityState === 'visible') void refreshAttention(); };
let changed: ReturnType<typeof setTimeout> | null = null, unwatch: (() => void) | null = null;
function start() {
  if (users++ > 0) return;
  // a decision taken anywhere in the console (a review, a refund, a reply) is reflected in the counts at once
  unwatch = onApiWrite((path) => {
    if (!path.startsWith('/admin/') || path.startsWith('/admin/alerts/')) return;
    if (changed) clearTimeout(changed);
    changed = setTimeout(() => void refreshAttention(), 400);
  });
  void refreshAttention();
  timer = setInterval(() => { if (document.visibilityState === 'visible') void refreshAttention(); }, POLL_MS);
  document.addEventListener('visibilitychange', onVisible);
}
function stop() {
  if (--users > 0) return;
  if (timer) clearInterval(timer);
  timer = null;
  unwatch?.(); unwatch = null;
  document.removeEventListener('visibilitychange', onVisible);
}
/** The counts and the latest notifications, kept fresh while a component that shows them is mounted. */
export function useAttention(): Attention | null {
  useEffect(() => { start(); return stop; }, []);
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => state);
}

const QUEUE_LABEL = (): Record<string, string> => ({
  cases: t('Disputes and purchase help', '纠纷与购买求助'), refunds: t('Refunds to decide', '待审批退款'), failed_refunds: t('Failed refunds', '失败的退款'),
  payouts: t('Withdrawals with an unknown outcome', '结果未知的提现'), settlement: t('Sales held for a settlement problem', '结算异常被暂扣的销售'),
  identity: t('Identity checks to review', '待复核的身份验证'), sanctions: t('Sanctions matches to review', '待复核的制裁名单匹配'),
  risk: t('Risk cases and appeals', '风控案件与申诉'), support: t('Support requests', '客服请求'), copyright: t('Copyright notices', '版权通知'),
  reviews: t('Versions to review before release', '发布前待审核的版本'), shelf: t('Requests to join the main store', '申请进入主商店'),
  storage: t('Storage requests', '存储空间申请'), game_reports: t('Reported games', '被举报的游戏'), players: t('Reported players', '被举报的玩家'),
  jam_reports: t('Event reports', '活动举报'),
});
export const queueLabel = (q: Pick<QueueCount, 'key' | 'label' | 'label_zh'>) => QUEUE_LABEL()[q.key] || (getLang().startsWith('zh') ? q.label_zh : q.label);
/** The admin page and section that holds a queue. */
export const queuePath = (q: Pick<QueueCount, 'tab' | 'view'>) => `${q.tab === 'jams' ? '/admin/jams' : `/${q.tab}`}?view=${q.view}`;
const shown = (n: number) => (n > 99 ? '99+' : String(n));

/** Where a notification leads, inside the console when it is an admin page here. */
export function alertTarget(a: Pick<AdminAlert, 'link'>): { to: string; inApp: boolean } | null {
  if (!a.link) return null;
  try {
    const u = new URL(a.link, location.origin);
    return u.host === location.host ? { to: u.pathname + u.search, inApp: true } : { to: u.href, inApp: false };
  } catch { return null; }
}

export async function markAlertsRead(ids: string[] | 'all') {
  await api('/admin/alerts/read', { body: ids === 'all' ? { all: true } : { ids } }).catch(() => null);
  await refreshAttention();
}

/** The count beside an admin page in the sidebar: what waits there. */
export function AdminNavCount({ tab }: { tab: string }) {
  const a = useAttention(), n = a?.tabs[tab] || 0;
  return n ? <span className="n num" aria-label={t('{n} waiting', '{n} 项待处理', { n })}>{shown(n)}</span> : null;
}

const CATEGORY = (): Record<string, string> => ({ money: t('Money', '资金'), security: t('Security', '安全'), safety: t('Safety', '内容安全'), ai: t('System', '系统'), legal: t('Legal', '法务'), support: t('Support', '客服') });
export const alertCategory = (c: string) => CATEGORY()[c] || c;

/** One notification row: unread ones in bold with a dot; opening it marks it read and goes where it leads. */
export function AlertRow({ a, onOpen }: { a: AdminAlert; onOpen?: () => void }) {
  const target = alertTarget(a);
  const open = () => {
    if (!a.read) void markAlertsRead([a.id]);
    onOpen?.();
    if (target) { if (target.inApp) navigate(target.to); else location.assign(target.to); }
  };
  return (
    <button type="button" className={a.read ? 'adm-alert' : 'adm-alert unread'} onClick={open} title={a.body.slice(0, 400) || undefined}>
      <span className="adm-alert-dot" aria-hidden="true" />
      <span className="adm-alert-text">
        <b>{a.subject}</b>
        <small>{alertCategory(a.category)} · {ago(a.created_at)}</small>
      </span>
    </button>
  );
}

/** The bell in the admin top bar: how many notifications this admin has not read, and the latest ones. */
export function AdminBell() {
  const a = useAttention(), [open, setOpen] = useState(false), ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    void refreshAttention();
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    addEventListener('mousedown', onDown); addEventListener('keydown', onKey);
    return () => { removeEventListener('mousedown', onDown); removeEventListener('keydown', onKey); };
  }, [open]);
  const unread = a?.unread || 0, todo = (a?.queues || []).filter((q) => q.n > 0);
  return (
    <div className="hc-dd adm-bell" ref={ref}>
      <button type="button" className="adm-bell-btn" onClick={() => setOpen(!open)} aria-haspopup="dialog" aria-expanded={open}
        aria-label={unread ? t('Notifications, {n} unread', '通知，{n} 条未读', { n: unread }) : t('Notifications', '通知')}>
        <Icon kind="bell" />{unread > 0 && <span className="n num">{shown(unread)}</span>}
      </button>
      {open && (
        <div className="surface-float adm-bell-pop" role="dialog" aria-label={t('Notifications', '通知')}>
          {todo.length > 0 && <>
            <div className="adm-pop-head"><b>{t('Waiting for you', '待你处理')}</b></div>
            <div className="adm-todo-mini">
              {todo.slice(0, 5).map((q) => (
                <Link key={q.key} to={queuePath(q)} onClick={() => setOpen(false)}>
                  <span className="clip">{queueLabel(q)}</span><span className="n num">{shown(q.n)}</span>
                </Link>
              ))}
            </div>
          </>}
          <div className="adm-pop-head">
            <b>{t('Notifications', '通知')}</b>
            <span className="hc-spacer" />
            {unread > 0 && <button type="button" className="adm-textbtn" onClick={() => void markAlertsRead('all')}>{t('Mark all read', '全部标为已读')}</button>}
          </div>
          {a?.alerts.length ? <div className="adm-alerts">{a.alerts.map((x) => <AlertRow key={x.id} a={x} onOpen={() => setOpen(false)} />)}</div>
            : <p className="adm-empty">{a ? t('No notifications yet.', '还没有通知。') : t('Loading…', '加载中…')}</p>}
          <Link className="adm-pop-all" to="/?view=alerts" onClick={() => setOpen(false)}>{t('See all notifications', '查看全部通知')}</Link>
        </div>
      )}
    </div>
  );
}

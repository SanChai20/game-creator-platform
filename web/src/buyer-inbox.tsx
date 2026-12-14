// Buyer messages (src/purchase-help.ts), the creator's side: an inbox of what buyers wrote about the games and skills they
// bought. It lives in two places that share one list: a round button in the corner beside the creator assistant, which
// opens a panel over the page, and a full page at /console/messages (in the sidebar, and where emails link with
// ?case=<id>). Both split the conversations into three views: waiting for your answer, answered, closed. The count of
// conversations waiting for the creator is kept here once, read every minute while the tab is visible, and shown on the
// corner button and the sidebar link.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, dateTime, Fail, navigate, query, t, useData, useLocation } from './lib';
import { Badge, Button, Help, Icon, ListPager, Segmented } from './ui';
import { Sk, Skeleton, SkT } from './ui/skeleton';
import { CaseStatusBadge, ChatDialog, topicLabel } from './purchase-help-ui';
import './buyer-inbox.css';

export type InboxFilter = 'pending' | 'handled' | 'closed';
type Counts = Record<InboxFilter, number>;
const isFilter = (v: unknown): v is InboxFilter => v === 'pending' || v === 'handled' || v === 'closed';

// ---- the waiting count, shared by the corner button and the sidebar ---------------------------------------------------
const POLL_MS = 60_000;
let counts: Counts | null = null;
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null, users = 0, inFlight = false;
function setCounts(c: Counts | null) { if (JSON.stringify(c) === JSON.stringify(counts)) return; counts = c; subs.forEach((f) => f()); }
/** Reads the counts again now (after a reply, a refund, or a list load that already has them). */
export async function refreshInbox(fresh?: Counts) {
  if (fresh) { setCounts(fresh); return; }
  if (inFlight) return;
  inFlight = true;
  try { const r = await api<{ counts?: Counts }>('/console/purchase-help?per_page=1'); if (r.counts) setCounts(r.counts); }
  catch { /* signed out or offline: keep what we had */ }
  finally { inFlight = false; }
}
const onVisible = () => { if (document.visibilityState === 'visible') void refreshInbox(); };
function start() {
  if (users++ > 0) return;
  void refreshInbox();
  timer = setInterval(() => { if (document.visibilityState === 'visible') void refreshInbox(); }, POLL_MS);
  document.addEventListener('visibilitychange', onVisible);
}
function stop() {
  if (--users > 0) return;
  if (timer) clearInterval(timer);
  timer = null;
  document.removeEventListener('visibilitychange', onVisible);
}
/** The inbox counts, kept fresh while a component that shows them is mounted. Null until the first read. */
export function useInboxCounts(on = true): Counts | null {
  useEffect(() => { if (!on) return; start(); return stop; }, [on]);
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => counts);
}

// ---- the list --------------------------------------------------------------------------------------------------------
export const filterLabel = (f: InboxFilter) => ({ pending: t('Pending', '待处理'), handled: t('Handled', '已处理'), closed: t('Closed', '已关闭') })[f];
const emptyText = (f: InboxFilter) => ({
  pending: t('Nothing is waiting for your answer.', '没有等你回复的留言。'),
  handled: t('No conversations you have answered are still open.', '没有你已回复、仍在进行中的对话。'),
  closed: t('No closed conversations yet.', '还没有已关闭的对话。'),
})[f];

function InboxRowsSkeleton({ n = 3, bare }: { n?: number; bare?: boolean }) {
  const rows = Array.from({ length: n }, (_, i) => (
    <div key={i} className="surface-sub bi-row bi-skel" aria-hidden="true">
      <span className="bi-what"><b><SkT w={`${34 + (i * 17) % 28}%`} /></b> <span className="mute"><SkT w={120} /></span></span>
      <span className="bi-badges"><Sk kind="tag" className="sk-badge" w={68} /></span>
      <small className="mute"><SkT w={`${54 + (i * 13) % 26}%`} /></small>
    </div>
  ));
  return bare ? <div className="bi-rows">{rows}</div> : <Skeleton className="bi-rows">{rows}</Skeleton>;
}

/** The three views and their conversations. Opening one shows the conversation in the chat dialog; onRefund lets the
 *  page behind (Sales) read its totals again after a refund. */
export function InboxList({ filter, onFilter, openId, onOpen, compact, onRefund, project, onCanReply }: {
  filter: InboxFilter; onFilter: (f: InboxFilter) => void; openId: string | null; onOpen: (id: string | null) => void; compact?: boolean; onRefund?: () => void;
  /** One game's conversations (its page in the project section, for the owner or a team member). */
  project?: string;
  /** Told whether the viewer may answer in this game (a team member at read only may not). */
  onCanReply?: (ok: boolean) => void;
}) {
  const [page, setPage] = useState(1);
  const per = compact ? 8 : 15;
  useEffect(() => setPage(1), [filter]);
  const { data, error, loading, stale, reload } = useData<any>(`/console/purchase-help?filter=${filter}&page=${page}&per_page=${per}${project ? `&project=${encodeURIComponent(project)}` : ''}`);
  // one game's counts are its own: the shared count (the corner button, the sidebar) stays the owner's whole inbox
  const c: Counts | null = data?.counts || (project ? null : counts);
  useEffect(() => { if (data?.counts && !project) void refreshInbox(data.counts); if (data?.you) onCanReply?.(!!data.you.reply); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  const reloadAll = () => { void reload(); void refreshInbox(); };
  const title = data?.cases?.find((x: any) => x.id === openId)?.title;

  return (
    <div className={'bi-list' + (compact ? ' is-compact' : '')}>
      <Segmented<InboxFilter> className="bi-tabs" label={t('Buyer messages', '买家留言')} value={filter} onChange={onFilter}
        options={(['pending', 'handled', 'closed'] as InboxFilter[]).map((f) => [f, <span key={f} className="bi-tab">{filterLabel(f)}{c && c[f] > 0 && <span className="bi-n num">{c[f]}</span>}</span>])} />
      {error && !data ? <Fail error={error} retry={reload} />
        : (loading && !data) || stale ? <InboxRowsSkeleton n={stale && data?.cases?.length ? Math.min(data.cases.length, 6) : 3} />
        : !data?.cases?.length ? (
          <div className="bi-empty">
            <span className="bi-empty-mark" aria-hidden="true"><Icon kind="inbox" /></span>
            <p className="mute">{emptyText(filter)}</p>
          </div>
        ) : (
          <div className="bi-rows">
            {data.cases.map((x: any) => (
              <button key={x.id} type="button" className="surface-sub bi-row" onClick={() => onOpen(x.id)} aria-haspopup="dialog">
                <span className="bi-what"><b>{x.title}</b> <span className="mute">· {x.buyer_name || '—'} · {topicLabel(x.topic)}</span></span>
                <span className="bi-badges">
                  {x.draft_at && x.status !== 'resolved' && <Badge tone="info">{t('Draft ready', '有草稿待确认')}</Badge>}
                  {x.refund_request_at && x.status !== 'resolved' && <Badge tone="warn">{t('Refund requested', '已申请退款')}</Badge>}
                  {filter !== 'pending' && x.status !== 'resolved' && x.last_from === 'buyer' && <Badge tone="warn">{t('Needs your answer', '待你回复')}</Badge>}
                  <CaseStatusBadge c={x} />
                </span>
                <small className="mute">{dateTime(x.updated_at)}{x.last_body ? ` · ${x.last_body}` : ''}</small>
              </button>
            ))}
          </div>
        )}
      {data && <ListPager flush compact={compact} page={page} total={data.total || 0} perPage={data.per_page || per} onPage={setPage} />}
      {openId && (
        <ChatDialog viewer="creator" caseId={openId} title={title || t('Buyer message', '买家留言')} escalateHours={data?.escalate_hours}
          onClose={() => { onOpen(null); reloadAll(); }} onChanged={(x) => { reloadAll(); if (x?.resolution === 'refunded') onRefund?.(); }} />
      )}
    </div>
  );
}

const ABOUT = () => t('Buyers can write to you about a game or skill they bought. Neither side sees the other\'s email address. If you cannot agree, the buyer can ask the platform to step in, and the platform may refund the sale, which takes your share of it back.', '买家可以就购买的游戏或技能联系你。双方都看不到对方的邮箱地址。如果无法达成一致，买家可以请平台介入，平台可能会退款，并扣回你在该笔销售中的分成。');

export function BuyerMessagesSkeleton() {
  const q = query();
  const filter: InboxFilter = isFilter(q.get('view')) ? q.get('view') as InboxFilter : 'pending';
  return (
    <Skeleton className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Buyer messages', '买家留言')}</h1>
          <p>{ABOUT()}</p>
        </div>
      </div>
      <section className="ap-sec bi-page">
        <div className="bi-list">
          <Segmented<InboxFilter> className="bi-tabs" label={t('Buyer messages', '买家留言')} value={filter} onChange={() => {}}
            options={(['pending', 'handled', 'closed'] as InboxFilter[]).map((f) => [f, <span key={f} className="bi-tab">{filterLabel(f)}</span>])} />
          <InboxRowsSkeleton n={3} bare />
        </div>
      </section>
    </Skeleton>
  );
}

// ---- the page --------------------------------------------------------------------------------------------------------
/** /console/messages: the whole inbox; /console/p/:id/messages: one game's, for its owner or a team member with buyer
 *  messages access. ?view= picks the view, ?case= opens a conversation (emails link here). */
export function BuyerMessagesPage({ project }: { project?: string }) {
  const [readOnly, setReadOnly] = useState(false);
  const base = project ? `/console/p/${project}/messages` : '/console/messages';
  const q = query();
  const [filter, setFilterState] = useState<InboxFilter>(() => isFilter(q.get('view')) ? q.get('view') as InboxFilter : 'pending');
  const [openId, setOpenId] = useState<string | null>(() => q.get('case'));
  // a link to another conversation while this page is open (from the assistant, say) opens it
  const loc = useLocation();
  useEffect(() => { const id = query().get('case'); if (id) setOpenId(id); }, [loc]);
  const setFilter = (f: InboxFilter) => { setFilterState(f); navigate(`${base}${f === 'pending' ? '' : `?view=${f}`}`, true); };
  const open = (id: string | null) => {
    setOpenId(id);
    if (!id && query().get('case')) navigate(`${base}${filter === 'pending' ? '' : `?view=${filter}`}`, true);
  };
  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Buyer messages', '买家留言')}{readOnly && <> <Badge>{t('Read only', '只读')}</Badge></>}</h1>
          <p>{ABOUT()}</p>
        </div>
      </div>
      <section className="ap-sec bi-page">
        <InboxList filter={filter} onFilter={setFilter} openId={openId} onOpen={open} project={project} onCanReply={(ok) => setReadOnly(!ok)} />
      </section>
    </div>
  );
}

// ---- the corner button and its panel ---------------------------------------------------------------------------------
/** Opening one corner panel closes the other (they open in the same place). */
export const DOCK_EVENT = 'hc:dock-open';
export const announceDock = (who: string) => dispatchEvent(new CustomEvent(DOCK_EVENT, { detail: who }));

function Panel({ onClose }: { onClose: () => void }) {
  const [filter, setFilter] = useState<InboxFilter>(() => counts && !counts.pending && counts.handled ? 'handled' : 'pending');
  const [openId, setOpenId] = useState<string | null>(null);
  const chatOpen = useRef(false); chatOpen.current = !!openId;
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !chatOpen.current) onClose(); };
    addEventListener('keydown', k);
    box.current?.focus({ preventScroll: true });
    return () => removeEventListener('keydown', k);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section ref={box} tabIndex={-1} className="bi-panel surface-float" role="dialog" aria-label={t('Buyer messages', '买家留言')}>
      <header className="bi-head">
        <span className="bi-mark" aria-hidden="true"><Icon kind="inbox" /></span>
        <div className="bi-title">
          <b>{t('Buyer messages', '买家留言')}</b>
          <small>{t('About games and skills buyers bought from you', '买家就购买的游戏和技能给你的留言')}</small>
        </div>
        <Help label={t('About buyer messages', '关于买家留言')} text={ABOUT()} />
        <Button variant="ghost" size="sm" iconOnly aria-label={t('Open as a page', '在页面中打开')} title={t('Open as a page', '在页面中打开')} onClick={() => { onClose(); navigate(`/console/messages${filter === 'pending' ? '' : `?view=${filter}`}`); }}><Icon kind="expand" /></Button>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('Close', '关闭')} onClick={onClose}><Icon kind="x" /></Button>
      </header>
      <div className="bi-body">
        <InboxList compact filter={filter} onFilter={setFilter} openId={openId} onOpen={setOpenId} />
      </div>
    </section>
  );
}

/** The round inbox button in the corner. `beside` moves it left of the assistant's button when that one is shown. */
export function InboxDock({ beside }: { beside: boolean }) {
  const [open, setOpen] = useState(false);
  const c = useInboxCounts();
  useEffect(() => {
    const on = (e: Event) => { if ((e as CustomEvent).detail !== 'inbox') setOpen(false); };
    addEventListener(DOCK_EVENT, on);
    return () => removeEventListener(DOCK_EVENT, on);
  }, []);
  useEffect(() => {
    if (!open) return;
    announceDock('inbox');
    document.documentElement.classList.add('bi-open');
    return () => document.documentElement.classList.remove('bi-open');
  }, [open]);
  const n = c?.pending || 0;
  const label = n ? t('Buyer messages, {n} waiting for you', '买家留言，{n} 条待回复', { n }) : t('Buyer messages', '买家留言');
  return (
    <>
      {open && <Panel onClose={() => setOpen(false)} />}
      <button type="button" className={'bi-fab surface-float' + (beside ? ' is-beside' : '') + (open ? ' is-open' : '')} aria-expanded={open} aria-label={open ? t('Close buyer messages', '关闭买家留言') : label} title={label} onClick={() => setOpen(!open)}>
        <Icon kind={open ? 'x' : 'inbox'} />
        {!open && n > 0 && <span className="bi-dot num" aria-hidden="true">{n > 99 ? '99+' : n}</span>}
      </button>
    </>
  );
}

/** The sidebar link's count: conversations waiting for the creator's answer. */
export function InboxNavCount() {
  const c = useInboxCounts();
  return c?.pending ? <span className="n num" aria-label={t('{n} waiting for you', '{n} 条待回复', { n: c.pending })}>{c.pending > 99 ? '99+' : c.pending}</span> : null;
}


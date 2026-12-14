// Purchase help (src/purchase-help.ts): the conversation about one purchase, as a standard chat panel. The buyer opens it
// from Purchases, the creator from Sales, an admin from Money. A fixed-height dialog: the header (what was bought, with
// whom, the status) and the composer stay put, only the messages scroll, newest at the bottom. The viewer's own messages
// are on the right, the other side's on the left with their name and time. Enter sends, Shift+Enter starts a new line.
// While it is open the conversation is read again every few seconds, so replies appear without reopening it.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { api, dateTime, t, useAct, useApp, gbp } from './lib';
import { ask } from './ask';
import { Badge, Button, Chip, Icon } from './ui';
import { Skeleton, SkLines, SkT } from './ui/skeleton';
import './purchase-help.css';

export type Viewer = 'buyer' | 'creator' | 'admin';
/** How often an open conversation is read again. */
const POLL_MS = 4000;
export interface CaseMsg { id: string; author: 'buyer' | 'creator' | 'platform'; kind: string; body: string; created_at: number }
export interface CaseData {
  id: string; item: 'game' | 'skill'; topic: string; status: 'open' | 'escalated' | 'resolved'; resolution: string | null;
  escalated_at: number | null; escalation_note: string | null; creator_requested_at?: number | null;
  created_at: number; updated_at: number; last_from: string;
  can_escalate: boolean; escalate_from: number | null;
  ai_triage?: { category?: string; urgency?: number; human?: number } | null;
  purchase: { id: string; title: string; slug: string; price_cents: number; status: string; refundable: boolean; created_at: number } | null;
  buyer: { name: string; email?: string | null }; creator: { name: string; email?: string | null };
  messages: CaseMsg[];
  /** A reply the creator assistant drafted: shown to the creator only, sent only when they send it. */
  draft?: { body: string; source: string; at: number } | null;
  /** A team member's request that the sale be refunded: the team sees it, never the buyer. */
  refund_request?: { by: string; at: number; note: string | null } | null;
}
/** What the signed-in creator-side viewer may do: the game's owner may do both; a project member what their access
 *  allows (answer: buyer messages edit; refund: buyer messages edit and finance edit). */
interface You { reply: boolean; refund: boolean }
type Topic = 'not_working' | 'refund' | 'other';

export const topicLabel = (k: string) => ({ not_working: t('It does not work', '无法正常使用'), refund: t('I want a refund', '我想退款'), other: t('Something else', '其他问题') } as Record<string, string>)[k] || k;

export function CaseStatusBadge({ c }: { c: Pick<CaseData, 'status' | 'resolution'> }) {
  if (c.status === 'escalated') return <Badge tone="warn">{t('Platform reviewing', '平台处理中')}</Badge>;
  if (c.status === 'resolved') return <Badge tone={c.resolution === 'refunded' ? 'good' : undefined}>{c.resolution === 'refunded' ? t('Refunded', '已退款') : t('Closed', '已关闭')}</Badge>;
  return <Badge tone="info">{t('Open', '进行中')}</Badge>;
}

function eventText(m: CaseMsg, who: (a: CaseMsg['author']) => string) {
  switch (m.kind) {
    case 'escalated': return t('{name} asked the platform to step in.', '{name} 请平台介入。', { name: who(m.author) });
    case 'creator_requested': return t('The platform asked the developer to step in for technical help.', '平台已请开发者协助处理技术问题。');
    case 'refund_agreed': return t('{name} agreed to a refund. The platform finishes it.', '{name} 已同意退款，由平台完成退款。', { name: who(m.author) });
    case 'refunded': return m.author === 'platform' && !m.body ? t('The purchase was refunded.', '该订单已退款。') : t('{name} refunded the purchase.', '{name} 已退款。', { name: who(m.author) });
    case 'resolved': return t('{name} marked this as sorted.', '{name} 标记为已解决。', { name: who(m.author) });
    case 'closed': return t('The platform closed the case without a refund.', '平台已关闭此事项，未退款。');
    case 'refund_sent': return t('{name} sent a refund. It shows here once the payment provider confirms it.', '{name} 已发起退款，支付机构确认后会显示在这里。', { name: who(m.author) });
    case 'refund_failed': return t('The refund failed, so no money went back yet. The platform will look at it.', '退款失败，款项尚未退回。平台会跟进处理。');
    case 'reopened': return t('{name} opened the conversation again.', '{name} 重新打开了对话。', { name: who(m.author) });
    default: return '';
  }
}

const sig = (x: CaseData | null) => x ? `${x.status}|${x.resolution}|${x.updated_at}|${x.messages.length}|${x.purchase?.status}|${x.draft?.at ?? ''}|${x.creator_requested_at ?? ''}` : 'none';

/**
 * The chat panel. The buyer passes purchaseId (the conversation may not exist yet: the first message starts it); the
 * creator and an admin pass caseId. onChanged runs after anything changes, so the list behind can refresh.
 */
export function ChatDialog({ viewer, purchaseId, caseId, title, onClose, onChanged }: {
  viewer: Viewer; purchaseId?: string; caseId?: string; title: string; onClose: () => void; onChanged?: (c: CaseData | null) => void; escalateHours?: number;
}) {
  const { busy, act } = useAct(), { toast } = useApp();
  const [c, setC] = useState<CaseData | null | undefined>(undefined);
  const [text, setText] = useState('');
  const [topic, setTopic] = useState<Topic>('not_working');
  const [mode, setMode] = useState<'message' | 'escalate'>('message');
  /** The draft (by its time) the creator already moved into the composer, so its card steps aside. */
  const [tookDraft, setTookDraft] = useState<number | null>(null);
  const [you, setYou] = useState<You>({ reply: true, refund: true });
  const latest = useRef(c); latest.current = c;
  const changed = useRef(onChanged); changed.current = onChanged;
  const closeRef = useRef(onClose); closeRef.current = onClose;
  const list = useRef<HTMLDivElement>(null), input = useRef<HTMLTextAreaElement>(null), box = useRef<HTMLDivElement>(null);
  const url = viewer === 'buyer' ? `/me/purchases/${encodeURIComponent(purchaseId || '')}/help` : viewer === 'creator' ? `/console/purchase-help/${encodeURIComponent(caseId || '')}` : `/admin/cases/${encodeURIComponent(caseId || '')}`;

  const apply = (x: CaseData | null) => { const diff = sig(x) !== sig(latest.current ?? null); setC(x); if (diff) changed.current?.(x); };

  // load, then read again every few seconds while the tab is visible (and at once when it comes back)
  useEffect(() => {
    let live = true, inFlight = false;
    const load = async (first = false) => {
      if (!live || inFlight || (!first && document.visibilityState !== 'visible')) return;
      inFlight = true;
      try { const r = await api<{ case: CaseData | null; you?: You }>(url); if (live && r.you) setYou(r.you); if (live) { if (first) setC(r.case); else if (sig(r.case) !== sig(latest.current ?? null)) apply(r.case); } }
      catch { if (first && live) setC(null); }
      finally { inFlight = false; }
    };
    void load(true);
    const id = setInterval(() => void load(), POLL_MS);
    const onVis = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { live = false; clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [url]); // eslint-disable-line react-hooks/exhaustive-deps

  // a dialog: Escape closes it and the page behind does not scroll
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRef.current(); };
    addEventListener('keydown', k);
    const html = document.documentElement, was = html.style.overflow, back = document.activeElement as HTMLElement | null;
    html.style.overflow = 'hidden';
    return () => { removeEventListener('keydown', k); html.style.overflow = was; back?.focus?.({ preventScroll: true }); };
  }, []);
  const loaded = c !== undefined;
  useEffect(() => { if (loaded) (input.current || box.current)?.focus({ preventScroll: true }); }, [loaded]);

  // the newest message is in view: on opening, and whenever one arrives
  const count = c?.messages.length || 0;
  useEffect(() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; }, [count, loaded]);

  // the composer grows with its text, up to a few lines
  useEffect(() => { const el = input.current; if (!el) return; el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 132) + 'px'; }, [text]);

  const who = (a: CaseMsg['author']) => a === 'platform' ? t('Platform', '平台') : a === 'creator'
    ? (viewer === 'creator' ? t('You', '你') : t('{name} (creator)', '{name}（创作者）', { name: c?.creator.name || '' }))
    : (viewer === 'buyer' ? t('You', '你') : t('{name} (buyer)', '{name}（买家）', { name: c?.buyer.name || '' }));
  const mine = (a: CaseMsg['author']) => (viewer === 'buyer' && a === 'buyer') || (viewer === 'creator' && a === 'creator') || (viewer === 'admin' && a === 'platform');

  const open = !!c && c.status !== 'resolved', p = c?.purchase;
  const canWrite = loaded && (viewer !== 'creator' || (open && you.reply));
  const trimmed = text.trim();

  const send = () => {
    if (busy) return;
    if (mode === 'escalate') {
      if (!c) return;
      act('esc', async () => {
        apply((await api<{ case: CaseData }>(`/me/purchase-help/${c.id}/escalate`, { body: { note: text } })).case);
        setText(''); setMode('message');
      }, t('The platform will look at it and write to you both.', '平台会查看并给你们双方回复。'));
      return;
    }
    if (trimmed.length < 2) return;
    const body = viewer === 'admin' ? { action: 'reply', note: text } : viewer === 'buyer' && !c ? { body: text, topic } : { body: text };
    const path = viewer === 'creator' ? `/console/purchase-help/${c!.id}/reply` : url;
    act('send', async () => { const r = await api<{ case: CaseData }>(path, { body }); setText(''); apply(r.case); });
  };
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter is a new line; Enter that confirms an input method's candidate (Chinese, Japanese…) does not send
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
  };
  const draft = viewer === 'creator' && open && you.reply && c?.draft && c.draft.at !== tookDraft ? c.draft : null;
  const useDraft = () => { if (!draft) return; setText(draft.body); setTookDraft(draft.at); setTimeout(() => input.current?.focus(), 0); };
  const sendDraft = () => {
    if (!draft || busy) return;
    act('send', async () => { const r = await api<{ case: CaseData }>(`/console/purchase-help/${c!.id}/reply`, { body: { body: draft.body } }); apply(r.case); }, t('Reply sent.', '回复已发送。'));
  };
  const dropDraft = () => act('drop', async () => { apply((await api<{ case: CaseData }>(`/console/purchase-help/${c!.id}/draft`, { method: 'DELETE' })).case); });
  const resolve = () => act('res', async () => { apply((await api<{ case: CaseData }>(`/me/purchase-help/${c!.id}/resolve`, { method: 'POST' })).case); }, t('Marked as sorted.', '已标记为已解决。'));
  const refund = async () => {
    if (!c || !p) return;
    const ok = await ask({
      title: viewer === 'creator' ? t('Refund {price} to {name}?', '确定向 {name} 退款 {price} 吗？', { price: gbp(p.price_cents), name: c.buyer.name }) : t('Refund {price} to the buyer?', '确定向买家退款 {price} 吗？', { price: gbp(p.price_cents) }),
      body: viewer === 'creator'
        ? t('The buyer gets their money back and loses the game, and your share of this sale is taken back.', '买家将收到退款并失去这款游戏，你在这笔销售中的分成会被扣回。')
        : t('Whatever the refund policy says, the buyer gets their money back and loses the game, and the creator\'s share of this sale is taken back.', '无论退款政策如何，买家都将收到退款并失去这款游戏，创作者在这笔销售中的分成会被扣回。'),
      confirm: t('Refund', '退款'), danger: true,
    });
    if (!ok) return;
    act('refund', async () => {
      const r = await api<{ case: CaseData }>(viewer === 'creator' ? `/console/purchase-help/${c.id}/refund` : `/admin/cases/${c.id}`, { body: viewer === 'creator' ? { note: text } : { action: 'refund', note: text } });
      setText(''); apply(r.case);
      // the creator's earnings did not cover their share: the platform finishes the refund (audit R16)
      toast(r.case.status === 'escalated' ? t('The platform finishes this refund and lets the buyer know.', '平台将完成这笔退款并通知买家。') : t('Refunded.', '已退款。'));
    });
  };
  // a member who may answer but not refund asks the team for the refund; nothing is sent to the buyer
  const askRefund = () => act('askref', async () => {
    apply((await api<{ case: CaseData }>(`/console/purchase-help/${c!.id}/refund-request`, { body: { note: text } })).case); setText('');
  }, t('Refund requested. The owner, an admin or a teammate who handles money sends it.', '已申请退款。由所有者、管理员或负责财务的成员发起退款。'));
  const close = async () => {
    if (!c || !(await ask({ title: t('Close this case without a refund?', '确定关闭此事项且不退款吗？'), body: t('Both sides are emailed, with your note. The buyer can open it again by writing.', '双方都会收到邮件和你的备注。买家再次留言即可重新打开。'), confirm: t('Close case', '关闭事项') }))) return;
    act('close', async () => { apply((await api<{ case: CaseData }>(`/admin/cases/${c.id}`, { body: { action: 'close', note: text } })).case); setText(''); }, t('Closed.', '已关闭。'));
  };
  const askCreator = () => {
    if (!c || busy) return;
    act('ask_creator', async () => {
      apply((await api<{ case: CaseData }>(`/admin/cases/${c.id}`, { body: { action: 'ask_creator', note: text } })).case);
      setText('');
    }, t('The developer was asked to step in.', '已通知开发者协助处理。'));
  };

  const hasCreator = !!c && (!!c.creator_requested_at || c.messages.some((m) => m.author === 'creator'));
  const other = viewer === 'buyer'
    ? (hasCreator && c?.creator.name ? t('Platform support · {name} (creator)', '平台支持 · {name}（创作者）', { name: c.creator.name }) : t('Platform support', '平台支持'))
    : viewer === 'creator' ? t('{name} (buyer)', '{name}（买家）', { name: c?.buyer.name || '—' })
    : c ? `${c.buyer.name} · ${c.creator.name}` : '';

  // the quiet line above the composer: what happens next
  const hint = !c ? null
    : c.status === 'escalated' && viewer === 'buyer' ? t('Our support team is reviewing your request and will reply here, usually within 2 business days.', '我们的支持团队正在查看你的请求，通常会在 2 个工作日内在此回复。')
    : c.status === 'escalated' && viewer === 'creator' ? t('The support team asked you to step in on this conversation for technical help.', '支持团队已请你介入此对话，协助处理技术问题。')
    : viewer === 'admin' && open && c.creator_requested_at ? t('Developer help requested on {when}.', '已于 {when} 请求开发者协助。', { when: dateTime(c.creator_requested_at) })
    : !open && viewer === 'buyer' ? t('Write again to open the conversation again…', '再次留言即可重新打开对话…')
    : null;

  return createPortal(
    <div className="modal" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box} className="ph-chat">
        <header className="ph-chat-head">
          <div className="ph-chat-title">
            <b>{title}</b>
            <span className="hc-small hc-mute">{other}{c ? ` · ${topicLabel(c.topic)}` : ''}{p ? ` · ${gbp(p.price_cents)}` : ''}</span>
            {viewer === 'admin' && c && <span className="hc-small hc-mute">{c.buyer.email || '—'} → {c.creator.email || '—'}{p ? ` · ${p.status}` : ''}</span>}
          </div>
          {c && <CaseStatusBadge c={c} />}
          <button type="button" className="hc-btn hc-btn--sm hc-btn--icon hc-btn--ghost" onClick={onClose} aria-label={t('Close', '关闭')}><Icon kind="x" /></button>
        </header>

        <div className="ph-chat-body" ref={list} aria-live="polite">
          {c === undefined ? (
            <Skeleton className="hc-col" style={{ gap: 14, width: '100%' }}>
              <div className="ph-msg">
                <div className="ph-meta hc-small"><SkT w={120} /></div>
                <div className="surface-sub ph-bubble"><SkLines lines={2} w={240} last={160} /></div>
              </div>
              <div className="ph-msg mine">
                <div className="ph-meta hc-small"><SkT w={100} /></div>
                <div className="surface-sub ph-bubble"><SkLines lines={2} w={200} last={130} /></div>
              </div>
            </Skeleton>
          ) : !c ? (
              <div className="ph-empty">
                <b>{t('Get help with your purchase', '获取购买帮助')}</b>
                <p className="hc-small hc-mute">{t('Tell us what went wrong with your purchase. Our team handles support and refunds directly, and will bring in the developer if technical help is needed.', '请告诉我们这笔购买出了什么问题。我们的团队会直接处理支持和退款请求，如需要技术协助也会请开发者介入。')}</p>
                <div className="ph-topics" role="group" aria-label={t('What is it about?', '是关于什么的？')}>
                  {(['not_working', 'refund', 'other'] as Topic[]).map((k) => (
                    <Chip key={k} active={topic === k} onClick={() => setTopic(k)}>{topicLabel(k)}</Chip>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <p className="ph-event hc-small hc-mute">{t('Started {when}', '发起于 {when}', { when: dateTime(c.created_at) })}</p>
                {c.messages.map((m) => m.kind === 'message' ? (
                  <div key={m.id} className={mine(m.author) ? 'ph-msg mine' : 'ph-msg'}>
                    <div className="ph-meta hc-small"><b>{who(m.author)}</b> <span className="hc-mute">{dateTime(m.created_at)}</span></div>
                    <div className={m.author === 'platform' && !mine(m.author) ? 'surface-sub ph-bubble platform' : 'surface-sub ph-bubble'}>{m.body}</div>
                  </div>
                ) : (
                  <p key={m.id} className="ph-event hc-small hc-mute">{eventText(m, who)}{m.body ? <> <q>{m.body}</q></> : null} · {dateTime(m.created_at)}</p>
                ))}
              </>
            )}
        </div>

        <footer className="ph-chat-foot">
          {hint && <p className="ph-hint hc-small hc-mute">{hint}</p>}
          {c && (open || viewer === 'buyer') && (
            <div className="ph-tools">
              {viewer === 'buyer' && c.status === 'open' && c.can_escalate && (mode === 'escalate'
                ? <Button size="sm" variant="ghost" onClick={() => setMode('message')}>{t('Cancel', '取消')}</Button>
                : <Button size="sm" onClick={() => { setMode('escalate'); input.current?.focus(); }}><Icon kind="flag" />{t('Ask the platform to step in', '请平台介入')}</Button>)}
              {viewer === 'buyer' && open && mode === 'message' && <Button size="sm" variant="ghost" disabled={busy === 'res'} onClick={resolve}><Icon kind="check" />{t('It is sorted', '已解决')}</Button>}
              {viewer === 'creator' && open && p?.refundable && you.refund && <Button size="sm" disabled={busy === 'refund'} onClick={refund}>{t('Refund this sale', '退款此订单')}</Button>}
              {viewer === 'creator' && open && p?.refundable && !you.refund && you.reply && !c.refund_request && <Button size="sm" disabled={busy === 'askref'} onClick={askRefund}>{t('Ask for a refund', '申请退款')}</Button>}
              {viewer === 'admin' && open && <Button size="sm" disabled={busy === 'ask_creator'} onClick={askCreator}>{t('Ask creator to help', '请创作者协助')}</Button>}
              {viewer === 'admin' && open && p?.refundable && <Button size="sm" variant="danger" disabled={busy === 'refund'} onClick={refund}>{t('Refund', '退款')}</Button>}
              {viewer === 'admin' && open && <Button size="sm" disabled={busy === 'close'} onClick={close}>{t('Close without refund', '关闭且不退款')}</Button>}
            </div>
          )}
          {viewer !== 'buyer' && open && c?.refund_request && (
            <p className="ph-hint hc-small">{t('{name} asked for a refund ({when}). Only your team sees this.', '{name} 申请了退款（{when}）。只有团队能看到。', { name: c.refund_request.by, when: dateTime(c.refund_request.at) })}{c.refund_request.note ? ` “${c.refund_request.note}”` : ''}</p>
          )}
          {draft && (
            <section className="ph-draft surface-sub" aria-label={t('Drafted reply', '草拟的回复')}>
              <div className="ph-draft-head hc-small"><Icon kind="ask" /><b>{draft.source === 'agent' ? t('Drafted by your agent', '你的 AI 代理起草的回复') : t('Drafted by the assistant', 'AI 助手起草的回复')}</b><span className="hc-mute">{dateTime(draft.at)} · {t('not sent yet', '尚未发送')}</span></div>
              <p className="ph-draft-body">{draft.body}</p>
              <div className="ph-tools">
                <Button size="sm" variant="ink" disabled={!!busy} onClick={sendDraft}><Icon kind="send" />{t('Send this reply', '发送这条回复')}</Button>
                <Button size="sm" disabled={!!busy} onClick={useDraft}>{t('Edit first', '先修改')}</Button>
                <Button size="sm" variant="ghost" disabled={!!busy} onClick={dropDraft}>{t('Discard', '丢弃')}</Button>
              </div>
            </section>
          )}
          {canWrite && (
            <div className={mode === 'escalate' ? 'ph-composer surface-sub escalate' : 'ph-composer surface-sub'}>
              {mode === 'escalate' && <span className="ph-to hc-small">{t('To the platform', '发给平台')}</span>}
              <textarea ref={input} rows={1} maxLength={mode === 'escalate' ? 1000 : 2000} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
                aria-label={t('Message', '消息')}
                placeholder={mode === 'escalate' ? t('What went wrong, and what you would like', '出了什么问题，你希望怎样处理')
                  : viewer === 'buyer' ? t('Describe what went wrong…', '描述遇到的问题…') : viewer === 'creator' ? t('Answer the buyer…', '回复买家…') : t('A note for the reply, refund, close, or creator request…', '回复、退款、关闭或请创作者协助的备注…')} />
              <button type="button" className="hc-btn hc-btn--sm hc-btn--icon hc-btn--primary ph-send" onClick={send}
                disabled={!!busy || (mode !== 'escalate' && trimmed.length < 2)} aria-label={mode === 'escalate' ? t('Send to the platform', '提交给平台') : viewer === 'admin' ? t('Reply to both', '回复双方') : t('Send', '发送')}><Icon kind="send" /></button>
            </div>
          )}
          {canWrite && <p className="ph-keys hc-small hc-mute">{t('Enter to send · Shift+Enter for a new line', 'Enter 发送 · Shift+Enter 换行')}</p>}
        </footer>
      </div>
    </div>,
    document.body,
  );
}

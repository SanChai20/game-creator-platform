// Purchase help (src/purchase-help.ts): the conversation about one purchase, as the buyer (Purchases), the creator
// (Sales) and an admin (Admin, Money) see it. The buyer writes to the creator; the creator answers and can refund the
// sale; the buyer can ask the platform to step in; an admin writes to both, refunds or closes the case.
import { useEffect, useRef, useState } from 'react';
import { api, dateTime, t, useAct, usd } from './lib';
import { ask } from './ask';
import { Badge, Button, Notice, Segmented, Textarea } from './ui';
import './purchase-help.css';

export type Viewer = 'buyer' | 'creator' | 'admin';
/** How often an open conversation is read again. */
const POLL_MS = 4000;
export interface CaseMsg { id: string; author: 'buyer' | 'creator' | 'platform'; kind: string; body: string; created_at: number }
export interface CaseData {
  id: string; item: 'game' | 'skill'; topic: string; status: 'open' | 'escalated' | 'resolved'; resolution: string | null;
  escalated_at: number | null; escalation_note: string | null; created_at: number; updated_at: number; last_from: string;
  can_escalate: boolean; escalate_from: number | null;
  purchase: { id: string; title: string; slug: string; price_cents: number; status: string; refundable: boolean; created_at: number } | null;
  buyer: { name: string; email?: string | null }; creator: { name: string; email?: string | null };
  messages: CaseMsg[];
}

export const topicLabel = (k: string) => ({ not_working: t('It does not work', '无法正常使用'), refund: t('I want a refund', '我想退款'), other: t('Something else', '其他问题') } as Record<string, string>)[k] || k;

export function CaseStatusBadge({ c }: { c: Pick<CaseData, 'status' | 'resolution'> }) {
  if (c.status === 'escalated') return <Badge tone="warn">{t('Platform reviewing', '平台处理中')}</Badge>;
  if (c.status === 'resolved') return <Badge tone={c.resolution === 'refunded' ? 'good' : undefined}>{c.resolution === 'refunded' ? t('Refunded', '已退款') : t('Closed', '已关闭')}</Badge>;
  return <Badge tone="info">{t('Open', '进行中')}</Badge>;
}

function event(m: CaseMsg, who: (a: CaseMsg['author']) => string) {
  switch (m.kind) {
    case 'escalated': return t('{name} asked the platform to step in.', '{name} 请平台介入。', { name: who(m.author) });
    case 'refunded': return m.author === 'platform' && !m.body ? t('The purchase was refunded.', '该订单已退款。') : t('{name} refunded the purchase.', '{name} 已退款。', { name: who(m.author) });
    case 'resolved': return t('{name} marked this as sorted.', '{name} 标记为已解决。', { name: who(m.author) });
    case 'closed': return t('The platform closed the case without a refund.', '平台已关闭此事项，未退款。');
    case 'reopened': return t('{name} opened the conversation again.', '{name} 重新打开了对话。', { name: who(m.author) });
    default: return '';
  }
}

/** The conversation, and what this viewer can do next. */
export function CaseThread({ c, viewer, onChange, escalateHours }: { c: CaseData; viewer: Viewer; onChange: (c: CaseData) => void; escalateHours?: number }) {
  const { busy, act } = useAct();
  const [text, setText] = useState('');
  const [why, setWhy] = useState<string | null>(null);
  // Live: while the conversation is open and the tab is visible, it is read again every few seconds, so the other side's
  // messages appear without closing the dialog. Only a change (a new message, a new status) is passed on.
  const latest = useRef(c); latest.current = c;
  const onChangeRef = useRef(onChange); onChangeRef.current = onChange;
  const listRef = useRef<HTMLOListElement>(null);
  const url = viewer === 'buyer' ? (c.purchase ? `/me/purchases/${c.purchase.id}/help` : null) : viewer === 'creator' ? `/console/purchase-help/${c.id}` : `/admin/cases/${c.id}`;
  useEffect(() => {
    if (!url) return;
    let live = true, inFlight = false;
    const sig = (x: CaseData) => `${x.status}|${x.resolution}|${x.updated_at}|${x.messages.length}|${x.purchase?.status}`;
    const tick = async () => {
      if (!live || inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const r = await api<{ case: CaseData | null }>(url);
        if (live && r.case && sig(r.case) !== sig(latest.current)) onChangeRef.current(r.case);
      } catch { /* a missed beat is retried on the next one */ } finally { inFlight = false; }
    };
    const id = setInterval(tick, POLL_MS);
    const onVis = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { live = false; clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [url]);
  // a new message scrolls the conversation to the end
  useEffect(() => { const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; }, [c.messages.length]);
  const who = (a: CaseMsg['author']) => a === 'platform' ? t('Platform', '平台') : a === 'creator'
    ? (viewer === 'creator' ? t('You', '你') : t('{name} (creator)', '{name}（创作者）', { name: c.creator.name }))
    : (viewer === 'buyer' ? t('You', '你') : t('{name} (buyer)', '{name}（买家）', { name: c.buyer.name }));
  const mine = (a: CaseMsg['author']) => (viewer === 'buyer' && a === 'buyer') || (viewer === 'creator' && a === 'creator') || (viewer === 'admin' && a === 'platform');
  const base = viewer === 'buyer' ? `/me/purchases/${c.purchase?.id}/help` : viewer === 'creator' ? `/console/purchase-help/${c.id}/reply` : `/admin/cases/${c.id}`;
  const send = () => act('send', async () => {
    const r = await api<{ case: CaseData }>(base, { body: viewer === 'admin' ? { action: 'reply', note: text } : { body: text } });
    setText(''); onChange(r.case);
  }, viewer === 'buyer' ? t('Sent to the creator.', '已发送给创作者。') : t('Sent.', '已发送。'));
  const escalate = () => act('esc', async () => {
    const r = await api<{ case: CaseData }>(`/me/purchase-help/${c.id}/escalate`, { body: { note: why || '' } });
    setWhy(null); onChange(r.case);
  }, t('The platform will look at it and write to you both.', '平台会查看并给你们双方回复。'));
  const resolve = () => act('res', async () => { onChange((await api<{ case: CaseData }>(`/me/purchase-help/${c.id}/resolve`, { method: 'POST' })).case); }, t('Marked as sorted.', '已标记为已解决。'));
  const refund = async () => {
    const p = c.purchase!;
    const ok = await ask({
      title: viewer === 'creator' ? t('Refund {price} to {name}?', '确定向 {name} 退款 {price} 吗？', { price: usd(p.price_cents), name: c.buyer.name }) : t('Refund {price} to the buyer?', '确定向买家退款 {price} 吗？', { price: usd(p.price_cents) }),
      body: viewer === 'creator'
        ? t('It comes from your Stripe balance, the platform gives back its fee on this sale, and the buyer loses the game.', '款项从你的 Stripe 余额中退出，平台退回这笔销售的抽成，买家将失去这款游戏。')
        : t('It comes from the creator\'s Stripe balance whatever the refund policy says, the platform gives back its fee, and the buyer loses the game.', '无论退款政策如何，款项都从创作者的 Stripe 余额中退出，平台退回抽成，买家将失去这款游戏。'),
      confirm: t('Refund', '退款'), danger: true,
    });
    if (!ok) return;
    act('refund', async () => {
      const r = await api<{ case: CaseData }>(viewer === 'creator' ? `/console/purchase-help/${c.id}/refund` : `/admin/cases/${c.id}`, { body: viewer === 'creator' ? { note: text } : { action: 'refund', note: text } });
      setText(''); onChange(r.case);
    }, t('Refunded.', '已退款。'));
  };
  const close = async () => {
    if (!(await ask({ title: t('Close this case without a refund?', '确定关闭此事项且不退款吗？'), body: t('Both sides are emailed, with your note. The buyer can open it again by writing.', '双方都会收到邮件和你的备注。买家再次留言即可重新打开。'), confirm: t('Close case', '关闭事项') }))) return;
    act('close', async () => { onChange((await api<{ case: CaseData }>(`/admin/cases/${c.id}`, { body: { action: 'close', note: text } })).case); setText(''); }, t('Closed.', '已关闭。'));
  };

  const open = c.status !== 'resolved', p = c.purchase;
  const canWrite = viewer === 'buyer' || open || viewer === 'admin';
  return (
    <div className="ph-thread">
      <div className="ph-head">
        <span className="hc-small hc-mute">{topicLabel(c.topic)} · {t('Started {when}', '发起于 {when}', { when: dateTime(c.created_at) })}</span>
        <span className="hc-spacer" />
        <CaseStatusBadge c={c} />
      </div>
      {viewer === 'admin' && <p className="hc-small hc-mute">{t('Buyer', '买家')}: {c.buyer.name} · {c.buyer.email || '—'} — {t('Creator', '创作者')}: {c.creator.name} · {c.creator.email || '—'}{p ? ` — ${p.title}, ${usd(p.price_cents)}, ${p.status}` : ''}</p>}
      <ol className="ph-msgs" ref={listRef} aria-live="polite">
        {c.messages.map((m) => m.kind === 'message' ? (
          <li key={m.id} className={mine(m.author) ? 'ph-msg mine' : 'ph-msg'}>
            <div className="ph-meta hc-small"><b>{who(m.author)}</b> <span className="hc-mute">{dateTime(m.created_at)}</span></div>
            <div className={m.author === 'platform' ? 'surface-sub ph-body platform' : 'surface-sub ph-body'}>{m.body}</div>
          </li>
        ) : (
          <li key={m.id} className="ph-event hc-small hc-mute">
            {event(m, who)} {m.body && <q>{m.body}</q>} <span>{dateTime(m.created_at)}</span>
          </li>
        ))}
      </ol>

      {c.status === 'escalated' && viewer !== 'admin' && <Notice tone="info">{t('The platform is reviewing this conversation and will write to you both, usually within 2 business days.', '平台正在查看此对话，通常会在 2 个工作日内给你们双方回复。')}</Notice>}
      {p && p.status !== 'paid' && p.status !== 'dispute_won' && open && <Notice tone="info">{t('This purchase is no longer active ({status}).', '该订单已不再有效（{status}）。', { status: p.status })}</Notice>}

      {canWrite && (
        <div className="ph-compose">
          <Textarea rows={3} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)}
            placeholder={viewer === 'buyer' ? (open ? t('Write to the creator…', '给创作者留言…') : t('Write again to open the conversation again…', '再次留言即可重新打开对话…')) : viewer === 'creator' ? t('Answer the buyer…', '回复买家…') : t('A note to both sides (sent with Reply, Refund or Close)…', '给双方的备注（随回复、退款或关闭一起发送）…')} />
          <div className="hc-row wrapx ph-actions">
            <Button variant="primary" size="sm" disabled={text.trim().length < 2 || busy === 'send'} onClick={send}>{viewer === 'admin' ? t('Reply to both', '回复双方') : t('Send', '发送')}</Button>
            {viewer === 'creator' && open && p?.refundable && <Button size="sm" disabled={busy === 'refund'} onClick={refund}>{t('Refund this sale', '退款此订单')}</Button>}
            {viewer === 'admin' && open && p?.refundable && <Button size="sm" variant="danger" disabled={busy === 'refund'} onClick={refund}>{t('Refund', '退款')}</Button>}
            {viewer === 'admin' && open && <Button size="sm" disabled={busy === 'close'} onClick={close}>{t('Close without refund', '关闭且不退款')}</Button>}
            {viewer === 'buyer' && open && <Button size="sm" variant="ghost" disabled={busy === 'res'} onClick={resolve}>{t('It is sorted', '已解决')}</Button>}
          </div>
        </div>
      )}

      {viewer === 'buyer' && c.status === 'open' && (c.can_escalate ? (
        why === null ? (
          <div className="hc-row wrapx ph-actions">
            <span className="hc-small hc-mute">{t('Cannot agree with the creator?', '与创作者无法达成一致？')}</span>
            <Button size="sm" onClick={() => setWhy('')}>{t('Ask the platform to step in', '请平台介入')}</Button>
          </div>
        ) : (
          <div className="ph-compose surface-sub ph-escalate">
            <b>{t('Ask the platform to step in', '请平台介入')}</b>
            <p className="hc-small hc-mute">{t('A person reads the whole conversation and can refund the purchase from the creator\'s account, even outside the refund policy. Say what you would like to happen.', '会有专人查看完整对话，即使超出退款政策，也可以从创作者账户为你退款。请说明你希望的处理方式。')}</p>
            <Textarea rows={2} maxLength={1000} value={why} onChange={(e) => setWhy(e.target.value)} placeholder={t('What went wrong, and what you would like', '出了什么问题，你希望怎样处理')} />
            <div className="hc-row wrapx ph-actions">
              <Button variant="primary" size="sm" disabled={busy === 'esc'} onClick={escalate}>{t('Send to the platform', '提交给平台')}</Button>
              <Button size="sm" variant="ghost" onClick={() => setWhy(null)}>{t('Cancel', '取消')}</Button>
            </div>
          </div>
        )
      ) : c.escalate_from ? (
        <p className="hc-small hc-mute">{t('If the creator has not answered by {when}, you can ask the platform to step in.', '如果创作者在 {when} 前仍未回复，你可以请平台介入。', { when: dateTime(c.escalate_from) })}</p>
      ) : null)}
      {viewer === 'creator' && open && c.last_from === 'buyer' && escalateHours != null && c.status === 'open' && !c.messages.some((m) => m.author === 'creator') && (
        <p className="hc-small hc-mute">{t('Answer within {h} hours, or the buyer can ask the platform to step in.', '请在 {h} 小时内回复，否则买家可以请平台介入。', { h: escalateHours })}</p>
      )}
    </div>
  );
}

/** The buyer's side in the purchase dialog: the conversation, or a short form to start one. */
export function PurchaseHelp({ purchaseId, existing, creatorName, onChanged }: { purchaseId: string; existing: boolean; creatorName?: string; onChanged?: () => void }) {
  const { busy, act } = useAct();
  const [c, setC] = useState<CaseData | null | undefined>(existing ? undefined : null);
  const [openForm, setOpenForm] = useState(false);
  const [topic, setTopic] = useState<'not_working' | 'refund' | 'other'>('not_working');
  const [text, setText] = useState('');
  useEffect(() => {
    if (!existing) return;
    let live = true;
    api<{ case: CaseData | null }>(`/me/purchases/${purchaseId}/help`).then((r) => live && setC(r.case), () => live && setC(null));
    return () => { live = false; };
  }, [purchaseId, existing]);
  if (c === undefined) {
    return <p className="hc-small hc-mute">{t('Loading the conversation…', '正在加载对话…')}</p>;
  }
  if (c) return <CaseThread c={c} viewer="buyer" onChange={(x) => { setC(x); onChanged?.(); }} />;
  if (!openForm) return (
    <div className="hc-row wrapx ph-actions">
      <span className="hc-small hc-mute">{t('A problem with this purchase?', '这笔购买有问题？')}</span>
      <Button size="sm" onClick={() => setOpenForm(true)}>{t('Contact the creator', '联系创作者')}</Button>
    </div>
  );
  const start = () => act('start', async () => {
    const r = await api<{ case: CaseData }>(`/me/purchases/${purchaseId}/help`, { body: { topic, body: text } });
    setC(r.case); setText(''); onChanged?.();
  }, t('Sent to the creator. You will get an email when they answer.', '已发送给创作者。对方回复时你会收到邮件。'));
  return (
    <div className="ph-compose">
      <b>{creatorName ? t('Write to {name}', '给 {name} 留言', { name: creatorName }) : t('Write to the creator', '给创作者留言')}</b>
      <p className="hc-small hc-mute">{t('The creator sold you this and answers questions about it first. Your email address is not shown to them. If you cannot agree, you can then ask the platform to step in.', '这件商品由创作者出售，相关问题由创作者先行处理。你的邮箱地址不会展示给对方。如果无法达成一致，你之后可以请平台介入。')}</p>
      <Segmented label={t('What is it about?', '是关于什么的？')} value={topic} onChange={setTopic} wrap options={[['not_working', topicLabel('not_working')], ['refund', topicLabel('refund')], ['other', topicLabel('other')]]} />
      <Textarea rows={4} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('What happened? Your device and browser help if something does not work.', '发生了什么？如果无法正常使用，请写上你的设备和浏览器。')} />
      <div className="hc-row wrapx ph-actions">
        <Button variant="primary" size="sm" disabled={text.trim().length < 2 || busy === 'start'} onClick={start}>{t('Send', '发送')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setOpenForm(false)}>{t('Cancel', '取消')}</Button>
      </div>
    </div>
  );
}

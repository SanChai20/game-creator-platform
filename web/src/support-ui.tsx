// Support requests on the site (src/support.ts): the person's own requests on Help and support, and the card an
// assistant shows when it offers to pass a problem to the support team. The card sends nothing by itself: the person
// reads and edits the summary and presses Send. Shared looks only (surfaces, pills, Button, Badge without dots).
import './support.css';
import { useEffect, useState } from 'react';
import { ago, api, getLang, t, useData } from './lib';
import { Badge, Button, Card, Field, Input, Select, Textarea } from './ui';
import { Icon } from './ui/icons';
import { Sk, Skeleton, SkBtn, SkLines, SkT } from './ui/skeleton';

export interface Handoff { topic: string; subject: string; summary: string; at: number }
interface TicketItem { id: string; subject: string; topic: string; status: 'open' | 'answered' | 'closed'; source: string; last_from: string; created_at: number; updated_at: number }
interface TicketFull extends TicketItem { messages: { id: string; author: 'user' | 'support'; body: string; created_at: number }[] }

export const TOPIC_LABEL = (k: string) => ({
  purchase: t('A purchase or refund', '购买或退款'),
  account: t('My account or sign-in', '账户或登录'),
  game_problem: t('A game does not work', '游戏无法正常运行'),
  creator: t('Selling games or payouts', '销售游戏或收款'),
  report: t('Reporting a problem with someone or something', '举报某人或某内容'),
  other: t('Something else', '其他问题'),
} as Record<string, string>)[k] || k;
const TOPICS = ['purchase', 'account', 'game_problem', 'creator', 'report', 'other'];

export function StatusPill({ status }: { status: string }) {
  return status === 'answered' ? <Badge dot={false} tone="good">{t('Answered', '已回复')}</Badge>
    : status === 'closed' ? <Badge dot={false}>{t('Closed', '已关闭')}</Badge>
    : <Badge dot={false} tone="accent">{t('Waiting for support', '等待客服回复')}</Badge>;
}

// ----- the card under an assistant's answer ---------------------------------------------------------------------------
export function HandoffCard({ sessionId, role, handoff, onDone, onDismiss }: { sessionId: string; role: 'player' | 'creator'; handoff: Handoff; onDone: (id: string) => void; onDismiss: () => void }) {
  const [subject, setSubject] = useState(handoff.subject), [body, setBody] = useState(handoff.summary);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api<{ ticket: { id: string } }>('/support/tickets', { body: { subject, body, topic: handoff.topic, source: role === 'creator' ? 'creator_assistant' : 'player_assistant', assistant_session: sessionId, lang: getLang() } });
      onDone(r.ticket.id);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const dismiss = async () => { onDismiss(); await api(`/assistant/sessions/${sessionId}/handoff`, { method: 'DELETE' }).catch(() => {}); };
  return (
    <div className="as-handoff surface-sub">
      <p className="as-handoff-h"><Icon kind="chat" /><b>{t('Send this to the support team?', '把这个问题转给客服团队？')}</b></p>
      <p className="mute">{t('A person on our team reads it, with this conversation, and answers by email and on the Help and support page. Nothing is sent until you press Send.', '我们的工作人员会阅读这段摘要和本次对话，并通过邮件和“帮助与客服”页面回复你。按下“发送”之前不会发出任何内容。')}</p>
      <Field label={t('Subject', '主题')}><Input value={subject} maxLength={120} onChange={(e) => setSubject(e.target.value)} /></Field>
      <Field label={t('What we will read', '客服将看到的内容')}><Textarea rows={5} value={body} maxLength={4000} onChange={(e) => setBody(e.target.value)} /></Field>
      {error && <p className="as-error" role="alert">{error}</p>}
      <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Button size="sm" variant="ink" loading={busy} disabled={busy || subject.trim().length < 3 || body.trim().length < 10} onClick={send}><Icon kind="send" />{t('Send to support', '发送给客服')}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={dismiss}>{t('Not now', '暂不需要')}</Button>
      </div>
    </div>
  );
}

// ----- Help and support: the person's own requests ---------------------------------------------------------------------
function Thread({ id, onBack, onChanged }: { id: string; onBack: () => void; onChanged: () => void }) {
  const { data, error, reload } = useData<{ ticket: TicketFull }>(`/support/tickets/${id}`);
  const [text, setText] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null);
  const tk = data?.ticket;
  const write = async () => {
    setBusy(true); setErr(null);
    try { await api(`/support/tickets/${id}/messages`, { body: { body: text } }); setText(''); await reload(); onChanged(); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const close = async () => {
    setBusy(true);
    try { await api(`/support/tickets/${id}/close`, { method: 'POST' }); await reload(); onChanged(); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="sp-thread">
      <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Button size="sm" variant="ghost" onClick={onBack}>{t('All requests', '全部请求')}</Button>
        <span className="hc-spacer" />
        {tk && tk.status !== 'closed' && <Button size="sm" variant="ghost" disabled={busy} onClick={close}>{t('Close request', '关闭请求')}</Button>}
      </div>
      {error && !data ? <p className="as-error">{error.message}</p> : !tk ? (
        <Skeleton className="sp-thread">
          <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}><b className="sp-subject"><SkT w={220} /></b><Sk kind="tag" className="sk-badge" w={96} /></div>
          <div className="sp-msgs">
            <div className="sp-msg is-me"><div className="surface-sub" style={{ minWidth: '54%' }}><small className="hc-mute"><SkT w={104} /></small><SkLines lines={2} /></div></div>
            <div className="sp-msg is-support"><div className="surface-sub" style={{ minWidth: '62%' }}><small className="hc-mute"><SkT w={128} /></small><SkLines lines={2} /></div></div>
          </div>
          <Field label={t('Add a message', '补充留言')}><Textarea rows={3} disabled /></Field>
          <div><SkBtn size="sm" w={84} /></div>
        </Skeleton>
      ) : (
        <>
          <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}><b className="sp-subject">{tk.subject}</b><StatusPill status={tk.status} /></div>
          <div className="sp-msgs">
            {tk.messages.map((m) => (
              <div key={m.id} className={'sp-msg ' + (m.author === 'support' ? 'is-support' : 'is-me')}>
                <div className="surface-sub">
                  <small className="hc-mute">{m.author === 'support' ? t('Support team', '客服团队') : t('You', '你')} · {ago(m.created_at)}</small>
                  <p>{m.body}</p>
                </div>
              </div>
            ))}
          </div>
          <Field label={tk.status === 'closed' ? t('Write again to reopen it', '再次留言即可重新打开') : t('Add a message', '补充留言')}>
            <Textarea rows={3} value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} />
          </Field>
          {err && <p className="as-error" role="alert">{err}</p>}
          <div><Button size="sm" variant="primary" loading={busy} disabled={busy || text.trim().length < 2} onClick={write}><Icon kind="send" />{t('Send', '发送')}</Button></div>
        </>
      )}
    </div>
  );
}

function NewRequest({ onCreated, onCancel }: { onCreated: (id: string) => void; onCancel: () => void }) {
  const [topic, setTopic] = useState('other'), [subject, setSubject] = useState(''), [body, setBody] = useState('');
  const [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null);
  const send = async () => {
    setBusy(true); setErr(null);
    try { const r = await api<{ ticket: { id: string } }>('/support/tickets', { body: { topic, subject, body, lang: getLang() } }); onCreated(r.ticket.id); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="sp-new">
      <Field label={t('What is it about?', '问题类型')}>
        <Select value={topic} onChange={(e) => setTopic(e.target.value)}>{TOPICS.map((k) => <option key={k} value={k}>{TOPIC_LABEL(k)}</option>)}</Select>
      </Field>
      <Field label={t('Subject', '主题')}><Input value={subject} maxLength={120} onChange={(e) => setSubject(e.target.value)} placeholder={t('For example: my purchase does not show in my library', '例如：购买的游戏没有出现在游戏库里')} /></Field>
      <Field label={t('What happened?', '具体情况')} hint={t('The game or page it is about, what you did, and what you expected.', '相关的游戏或页面、你做了什么、本来期望怎样。')}>
        <Textarea rows={6} value={body} maxLength={4000} onChange={(e) => setBody(e.target.value)} />
      </Field>
      {err && <p className="as-error" role="alert">{err}</p>}
      <div className="hc-row" style={{ gap: 8 }}>
        <Button variant="primary" loading={busy} disabled={busy || subject.trim().length < 3 || body.trim().length < 10} onClick={send}><Icon kind="send" />{t('Send to support', '发送给客服')}</Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>{t('Cancel', '取消')}</Button>
      </div>
    </div>
  );
}

function MyRequestsListSkeleton({ bare }: { bare?: boolean }) {
  const inner = (
    <ul className="sp-list" aria-hidden="true">
      {[0, 1].map((i) => (
        <li key={i}>
          <div className="sp-item" style={{ cursor: 'default' }}>
            <span className="sp-item-main"><b><SkT w={i ? '46%' : '58%'} /></b><small className="hc-mute"><SkT w={164} /></small></span>
            <Sk kind="tag" className="sk-badge" w={92} />
          </div>
        </li>
      ))}
    </ul>
  );
  return bare ? inner : <Skeleton>{inner}</Skeleton>;
}

export function MyRequestsSkeleton({ bare }: { bare?: boolean }) {
  const inner = (
    <Card pad title={t('Your requests', '你的请求')} actions={<SkBtn size="sm" w={118} />}>
      <MyRequestsListSkeleton bare />
    </Card>
  );
  return bare ? inner : <Skeleton>{inner}</Skeleton>;
}

/** The signed-in person's requests: a list, one request's conversation, or a new request. ?request=<id> opens one. */
export function MyRequests() {
  const { data, reload } = useData<{ tickets: TicketItem[] }>('/support/tickets');
  const [view, setView] = useState<{ kind: 'list' } | { kind: 'new' } | { kind: 'one'; id: string }>(() => {
    const id = new URLSearchParams(location.search).get('request');
    return id && /^st_[A-Za-z0-9]+$/.test(id) ? { kind: 'one', id } : { kind: 'list' };
  });
  useEffect(() => { if (view.kind === 'list') reload(); }, [view.kind]);   // eslint-disable-line react-hooks/exhaustive-deps
  const list = data?.tickets || [];
  return (
    <Card pad title={t('Your requests', '你的请求')} actions={view.kind === 'list' ? <Button size="sm" variant="ink" onClick={() => setView({ kind: 'new' })}><Icon kind="plus" />{t('New request', '新建请求')}</Button> : undefined}>
      {view.kind === 'new' ? <NewRequest onCreated={(id) => setView({ kind: 'one', id })} onCancel={() => setView({ kind: 'list' })} />
        : view.kind === 'one' ? <Thread id={view.id} onBack={() => setView({ kind: 'list' })} onChanged={reload} />
        : !data ? <MyRequestsListSkeleton />
        : !list.length ? <p className="hc-mute">{t('No requests yet. Write to us here and a person will answer, by email and on this page.', '还没有请求。在这里给我们留言，会有专人通过邮件和本页面回复你。')}</p>
        : (
          <ul className="sp-list">
            {list.map((x) => (
              <li key={x.id}>
                <button type="button" className="sp-item" onClick={() => setView({ kind: 'one', id: x.id })}>
                  <span className="sp-item-main"><b>{x.subject}</b><small className="hc-mute">{TOPIC_LABEL(x.topic)} · {ago(x.updated_at)}{x.source !== 'form' ? ' · ' + t('from the assistant', '由助手转来') : ''}</small></span>
                  <StatusPill status={x.status} />
                </button>
              </li>
            ))}
          </ul>
        )}
    </Card>
  );
}

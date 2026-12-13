// The assistants: a round "ask" button in the corner and the conversation panel it opens. The creator assistant on the
// Creator site, only for accounts with a valid creator license; the player assistant on the Play site, for signed-in
// players. The Worker decides which one answers from the site, and checks again on every request (src/assistant.ts).
// When an assistant offers to pass a problem to the support team, a card under its answer lets the person send it or not
// (support-ui.tsx HandoffCard): the assistant itself never contacts anyone.
// The panel is a floating card on wide screens and a full-height sheet on phones. Conversations are kept on the server:
// a new one, the list of earlier ones, and deleting one or all of them.
import './assistant.css';
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, ago, api, getLang, navigate, t } from './lib';
import { ask } from './ask';
import { Button } from './ui';
import { Icon } from './ui/icons';
import { parseEvents, safeHref } from './assistant-links';
import { HandoffCard, type Handoff } from './support-ui';

export type Role = 'player' | 'creator';

interface Session { id: string; title: string; updated_at: number; messages: number; busy?: boolean; handoff?: Handoff | null }
interface Msg { role: 'user' | 'assistant' | 'note'; text: string; tools?: string[]; error?: boolean; pending?: boolean }

const TOOL_LABEL = (name: string) => ({
  platform_docs_list: t('Looking through the docs', '查看文档目录'),
  platform_docs_read: t('Reading the docs', '阅读文档'),
  platform_docs_search: t('Searching the docs', '搜索文档'),
  my_account: t('Checking your account', '查看你的账户'),
  my_play: t('Checking what you play', '查看你的游玩记录'),
  my_creator: t('Checking your Creator Console', '查看你的创作者控制台'),
  my_game: t('Checking your game', '查看你的游戏'),
  store_game: t('Checking the game page', '查看游戏页面'),
  store: t('Checking the store', '查看商店'),
  my_buyer_message: t('Reading a buyer message', '阅读买家留言'),
  draft_buyer_reply: t('Drafting a reply for you to review', '起草回复，等你确认'),
  my_support: t('Checking your support requests', '查看你的客服请求'),
  my_support_request: t('Reading a support request', '阅读客服请求'),
  my_purchase_help: t('Reading your message about a purchase', '阅读你关于购买的留言'),
  request_human_support: t('Preparing a note for the support team', '准备转给客服的摘要'),
} as Record<string, string>)[name] || t('Looking it up', '查询中');

const PLAYER_STARTERS = () => [
  t('A game I bought does not start. What can I do?', '我买的游戏打不开，该怎么办？'),
  t('How do refunds work, and can I get one for my last purchase?', '退款怎么处理？我最近一次购买能退吗？'),
  t('Which games have I played the most this month?', '这个月我玩得最多的是哪些游戏？'),
  t('Find me a relaxing puzzle game under £5', '帮我找一款 5 英镑以内的休闲解谜游戏'),
  t('How do I turn on two-factor sign-in?', '怎么开启两步验证？'),
];
const STARTERS = () => [
  t('Summarize my pending buyer messages and draft replies', '总结待处理的买家留言并起草回复'),
  t('How do refunds work for my paid game?', '我的付费游戏怎么处理退款？'),
  t('How much have my games sold, and how do players pay me?', '我的游戏卖了多少，玩家如何向我付款？'),
  t('Which games have I played the most?', '我玩得最多的是哪些游戏？'),
  t('What does a version need before I can publish it?', '一个版本要满足什么条件才能发布？'),
];

// A HearthCade link in an answer opens in the app (the other HearthCade site in this tab), like any other link on the
// page; on a phone the panel covers the page, so it steps aside first.
function AnswerLink({ href, children }: { href: string; children: ReactNode }) {
  const close = () => { if (window.matchMedia('(max-width: 720px)').matches) dispatchEvent(new CustomEvent('hc:dock-open', { detail: 'page' })); };
  return <Link to={href} onClick={close}>{children}</Link>;
}

// ----- answers: a small Markdown reader that builds elements (never HTML), keeps only HearthCade links, no pictures -----
function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`\n]+`)|\*\*([^*]+)\*\*|\*([^*\n]+)\*(?![\w*])|!\[([^\]]*)\]\([^)]*\)|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let last = 0, m: RegExpExecArray | null, i = 0;
  while ((m = re.exec(text))) {
    // italics need no word character or * just before them: checked here, as old Safari (before 16.4) cannot parse a
    // lookbehind and would refuse the whole file
    if (m[3] && /[\w*]/.test(text[m.index - 1] || '')) { re.lastIndex = m.index + 1; continue; }
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${i++}`;
    if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) out.push(<b key={k}>{inline(m[2], k)}</b>);
    else if (m[3]) out.push(<i key={k}>{m[3]}</i>);
    else if (m[4] !== undefined) out.push(m[4]);   // a picture: only its words
    else if (m[5]) { const href = safeHref(m[6], location.href); out.push(href ? <AnswerLink key={k} href={href}>{m[5]}</AnswerLink> : `${m[5]} (${m[6]})`); }
    else if (m[7]) { const href = safeHref(m[7], location.href); out.push(href ? <AnswerLink key={k} href={href}>{m[7]}</AnswerLink> : m[7]); }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function AnswerText({ text }: { text: string }) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const blocks: ReactNode[] = [];
  let para: string[] = [], list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (para.length) { blocks.push(<p key={blocks.length}>{inline(para.join('\n'), 'p' + blocks.length)}</p>); para = []; }
    if (list) { const L = list.ordered ? 'ol' : 'ul', n = blocks.length; blocks.push(<L key={n}>{list.items.map((x, i) => <li key={i}>{inline(x, `l${n}-${i}`)}</li>)}</L>); list = null; }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
      blocks.push(<pre key={blocks.length}><code>{code.join('\n')}</code></pre>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] || '') && (lines[i + 1] || '').includes('-')) {
      flush();
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line), rows: string[][] = [];
      i++;
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) rows.push(cells(lines[++i]));
      const n = blocks.length;
      blocks.push(<div key={n} className="as-table"><table><thead><tr>{head.map((h, j) => <th key={j}>{inline(h, `h${n}-${j}`)}</th>)}</tr></thead><tbody>{rows.map((r, ri) => <tr key={ri}>{r.map((c, j) => <td key={j}>{inline(c, `c${n}-${ri}-${j}`)}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flush(); blocks.push(<p key={blocks.length} className="as-h">{inline(h[2], 'h' + blocks.length)}</p>); continue; }
    const li = line.match(/^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/);
    if (li) {
      const ordered = !!li[2];
      if (para.length || (list && list.ordered !== ordered)) flush();
      if (!list) list = { ordered, items: [] };
      list.items.push(li[3]);
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (list && /^\s{2,}/.test(line)) { list.items[list.items.length - 1] += ' ' + line.trim(); continue; }
    if (list) flush();
    para.push(line);
  }
  flush();
  return <div className="as-md">{blocks}</div>;
}

// ----- the panel ------------------------------------------------------------------------------------------------
function Panel({ onClose, role }: { onClose: () => void; role: Role }) {
  const KEY = role === 'creator' ? 'gcp.assistant.session' : 'gcp.assistant.player.session';
  const name = role === 'creator' ? t('Creator assistant', '创作助手') : t('Player assistant', '玩家助手');
  const [sent, setSent] = useState<string | null>(null);
  const [view, setView] = useState<'chat' | 'history'>('chat');
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [usage, setUsage] = useState<{ used: number; limit: number } | null>(null);
  const [current, setCurrent] = useState<Session | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [loadingChat, setLoadingChat] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // the assistant is paused or its daily limit is used up: the support team is offered instead
  const [human, setHuman] = useState(false);
  const scroller = useRef<HTMLDivElement>(null), input = useRef<HTMLTextAreaElement>(null), stop = useRef<AbortController | null>(null);
  const stick = useRef(true);

  const loadList = useCallback(async () => {
    try {
      const r = await api<{ sessions: Session[]; used_today: number; daily_limit: number }>('/assistant/sessions');
      setSessions(r.sessions); setUsage({ used: r.used_today, limit: r.daily_limit });
      return r.sessions;
    } catch (e) { setError((e as Error).message); return []; }
  }, []);

  const open = useCallback(async (s: Session) => {
    setCurrent(s); setView('chat'); setMsgs([]); setError(null); setLoadingChat(true);
    try { const r = await api<{ messages: Msg[] }>(`/assistant/sessions/${s.id}`); setMsgs(r.messages); stick.current = true; }
    catch (e) { setError((e as Error).message); }
    finally { setLoadingChat(false); }
    setSent(null);
    try { sessionStorage.setItem(KEY, s.id); } catch { /* private mode */ }
  }, [KEY]);

  const fresh = () => { setCurrent(null); setMsgs([]); setView('chat'); setError(null); setSent(null); try { sessionStorage.removeItem(KEY); } catch { /* */ } setTimeout(() => input.current?.focus(), 0); };

  useEffect(() => {
    loadList().then((list) => {
      let last: string | null = null;
      try { last = sessionStorage.getItem(KEY); } catch { /* */ }
      const s = last && list.find((x) => x.id === last);
      if (s) open(s);
    });
    setTimeout(() => input.current?.focus(), 50);
    return () => stop.current?.abort();
  }, [loadList, open, KEY]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs, activity]);

  const send = async (raw: string) => {
    const q = raw.trim();
    if (!q || busy) return;
    setError(null); setHuman(false); setBusy(true); setText(''); stick.current = true;
    let s = current;
    try {
      if (!s) { s = (await api<{ session: Session }>('/assistant/sessions', { method: 'POST' })).session; setCurrent(s); try { sessionStorage.setItem(KEY, s.id); } catch { /* */ } }
    } catch (e) { setError((e as Error).message); setBusy(false); setText(q); return; }
    setMsgs((m) => [...m, { role: 'user', text: q }, { role: 'assistant', text: '', pending: true, tools: [] }]);
    const ctl = new AbortController(); stop.current = ctl;
    const patch = (f: (a: Msg) => Msg) => setMsgs((m) => { const c = m.slice(), i = c.length - 1; if (c[i]?.role === 'assistant') c[i] = f(c[i]); return c; });
    try {
      const res = await fetch(`/api/assistant/sessions/${s.id}/messages?lang=${encodeURIComponent(getLang())}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: q }), signal: ctl.signal });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        setHuman(res.status === 429 && (j.code === 'daily_limit' || j.code === 'assistant_paused'));
        throw new Error(res.status === 429 && j.code === 'daily_limit' ? t('You reached today\'s limit of assistant messages. It resets at midnight UTC.', '今天的助手提问次数已用完，UTC 零点重置。')
          : res.status === 429 && j.code === 'assistant_paused' ? t('The assistant is not taking messages right now. Try again later.', '助手暂时不接收消息，请稍后再试。')
          : res.status === 429 ? t('Too many messages at once. Wait a minute and try again.', '提问太频繁了，请稍等一分钟再试。')
          : res.status === 409 ? t('This conversation is still answering. Wait a moment.', '这个对话还在回答上一条，请稍等。')
          : j.error || t('The assistant could not answer just now. Try again in a moment.', '助手暂时无法回答，请稍后再试。'));
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const p = parseEvents(buf + value); buf = p.rest;
        for (const { event, data } of p.events) {
          if (event === 'delta') { setActivity(null); patch((a) => ({ ...a, text: a.text + String(data.t || '') })); }
          else if (event === 'tool' && data.phase === 'start') { setActivity(TOOL_LABEL(String(data.name))); patch((a) => ({ ...a, tools: [...(a.tools || []), String(data.name)] })); }
          else if (event === 'compact') setActivity(t('Summarizing the earlier conversation', '正在压缩较早的对话'));
          else if (event === 'handoff') { setSent(null); setCurrent((c) => c ? { ...c, handoff: data as unknown as Handoff } : c); }
          else if (event === 'error') patch((a) => ({ ...a, error: true, text: a.text || (data.code === 'model' ? t('The assistant could not answer just now. Try again in a moment.', '助手暂时无法回答，请稍后再试。') : t('Something went wrong on our side. Try again.', '我们这边出了点问题，请重试。')) }));
          else if (event === 'done') { if (data.session) setCurrent(data.session); }
        }
      }
      patch((a) => ({ ...a, pending: false }));
    } catch (e) {
      if ((e as Error).name === 'AbortError') patch((a) => ({ ...a, pending: false, text: a.text || t('Stopped.', '已停止。') }));
      else { setMsgs((m) => m.filter((x) => !(x.role === 'assistant' && x.pending && !x.text))); setError((e as Error).message); setText(q); }
    } finally {
      setBusy(false); setActivity(null); stop.current = null;
      loadList();
    }
  };

  const remove = async (s: Session) => {
    if (!(await ask({ title: t('Delete this conversation?', '删除这个对话？'), body: s.title || undefined, confirm: t('Delete', '删除'), danger: true }))) return;
    try { await api(`/assistant/sessions/${s.id}`, { method: 'DELETE' }); if (current?.id === s.id) fresh(); loadList(); }
    catch (e) { setError((e as Error).message); }
  };
  const removeAll = async () => {
    if (!(await ask({ title: t('Delete all conversations?', '删除全部对话？'), body: t('Every conversation with the assistant is deleted. This cannot be undone.', '与助手的所有对话都会被删除，无法恢复。'), confirm: t('Delete all', '全部删除'), danger: true }))) return;
    try { await api('/assistant/sessions', { method: 'DELETE' }); fresh(); loadList(); }
    catch (e) { setError((e as Error).message); }
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); }
  };
  const left = usage && usage.limit > 0 ? Math.max(0, usage.limit - usage.used) : null;

  return (
    <section className={'as-panel surface-float' + (role === 'player' ? ' as-panel--play' : '')} role="dialog" aria-label={name}>
      <header className="as-head">
        <span className="as-mark" aria-hidden="true"><Icon kind="ask" /></span>
        <div className="as-title">
          <b>{view === 'history' ? t('Conversations', '对话记录') : current?.title || name}</b>
          <small>{view === 'history' ? t('Kept until you delete them', '保留到你删除为止') : role === 'creator' ? t('Answers from the docs and your account. Read-only.', '根据文档和你的账户回答，只读。') : t('Answers from the help pages and your account. Read-only.', '根据帮助页面和你的账户回答，只读。')}</small>
        </div>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('Conversations', '对话记录')} aria-pressed={view === 'history'} onClick={() => { setView(view === 'history' ? 'chat' : 'history'); loadList(); }}><Icon kind="history" /></Button>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('New conversation', '新对话')} onClick={fresh} disabled={busy}><Icon kind="plus" /></Button>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('Close', '关闭')} onClick={onClose}><Icon kind="x" /></Button>
      </header>

      {view === 'history' ? (
        <div className="as-body as-history">
          {!sessions ? <p className="mute as-empty-line">{t('Loading', '加载中')}…</p>
            : !sessions.length ? <p className="mute as-empty-line">{t('No conversations yet.', '还没有对话。')}</p>
            : <ul className="as-list">
                {sessions.map((s) => (
                  <li key={s.id} className={current?.id === s.id ? 'is-current' : undefined}>
                    <button type="button" className="as-item" onClick={() => open(s)}>
                      <b>{s.title || t('New conversation', '新对话')}</b>
                      <small>{ago(s.updated_at)}</small>
                    </button>
                    <Button variant="ghost" size="sm" iconOnly aria-label={t('Delete', '删除')} onClick={() => remove(s)}><Icon kind="trash" /></Button>
                  </li>
                ))}
              </ul>}
          {!!sessions?.length && <div className="as-history-foot"><Button variant="danger" size="sm" onClick={removeAll}>{t('Delete all', '全部删除')}</Button></div>}
        </div>
      ) : (
        <div className="as-body" ref={scroller} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }} aria-live="polite">
          {loadingChat ? <p className="mute as-empty-line">{t('Loading', '加载中')}…</p>
            : !msgs.length ? (
              <div className="as-welcome">
                <p className="as-h">{t('Hi! Ask me anything about HearthCade.', '你好！关于 HearthCade 有什么都可以问我。')}</p>
                <p className="mute">{role === 'creator'
                  ? t('I know the docs, the terms and the policies, and I can look at your own account: what you play, your games, players and earnings. I can only read, never change anything.', '我熟悉平台的文档、条款和政策，也能查看你自己账户里的信息：玩过的游戏、你的作品、玩家和收入。我只能读取，不会改动任何东西。')
                  : t('I know the help pages and the policies, and I can look at your own account: your library, play time, purchases, gifts and requests. I can only read, never change anything. If I cannot solve something, I can pass it to our support team.', '我熟悉帮助页面和平台政策，也能查看你自己账户里的信息：游戏库、游玩时长、购买、礼物和客服请求。我只能读取，不会改动任何东西。如果我解决不了，可以帮你转给客服团队。')}</p>
                <div className="as-starters">
                  {(role === 'creator' ? STARTERS() : PLAYER_STARTERS()).map((q) => <button key={q} type="button" className="chip" onClick={() => send(q)}>{q}</button>)}
                </div>
              </div>
            ) : msgs.map((m, i) => m.role === 'note' ? (
              <p key={i} className="as-note mute">{t('Earlier messages were summarized to keep the conversation going.', '较早的消息已压缩成摘要，对话可以继续。')}</p>
            ) : m.role === 'user' ? (
              <div key={i} className="as-msg as-user"><div className="surface-sub">{m.text}</div></div>
            ) : (
              <div key={i} className={'as-msg as-bot' + (m.error ? ' is-error' : '')}>
                {!!m.tools?.length && <div className="as-tools">{[...new Set(m.tools)].map((n) => <span key={n} className="chip">{TOOL_LABEL(n)}</span>)}</div>}
                {m.text ? <AnswerText text={m.text} /> : m.pending ? <p className="mute as-typing">{activity || t('Thinking', '思考中')}<span aria-hidden="true">…</span></p> : null}
                {m.pending && m.text && activity && <p className="mute as-typing">{activity}<span aria-hidden="true">…</span></p>}
                {!m.pending && m.tools?.includes('draft_buyer_reply') && (
                  <div className="as-draft surface-sub">
                    <p>{t('Drafts are not sent. Review, edit and send each one yourself.', '草稿不会自动发送，请逐条检查、修改后自己发送。')}</p>
                    <Button size="sm" variant="ink" onClick={() => { onClose(); navigate('/console/messages'); }}><Icon kind="inbox" />{t('Review drafts', '去审阅草稿')}</Button>
                  </div>
                )}
              </div>
            ))}
          {!loadingChat && current?.handoff && !busy && (
            <HandoffCard key={current.handoff.at} sessionId={current.id} role={role} handoff={current.handoff}
              onDone={(id) => { setSent(id); setCurrent((c) => c ? { ...c, handoff: null } : c); }}
              onDismiss={() => setCurrent((c) => c ? { ...c, handoff: null } : c)} />
          )}
          {sent && (
            <div className="as-handoff-done">
              <p><b>{t('Sent to the support team.', '已发送给客服团队。')}</b> {t('A person will answer by email and on the Help and support page.', '工作人员会通过邮件和“帮助与客服”页面回复你。')}</p>
              <div><Button size="sm" variant="secondary" onClick={() => { onClose(); navigate(`/support?request=${encodeURIComponent(sent)}`); }}>{t('See your request', '查看你的请求')}</Button></div>
            </div>
          )}
          {error && <p className="as-error" role="alert">{error}</p>}
          {/* the person can always reach a human, also when the assistant is paused or its daily limit is used up (audit P1-C4) */}
          {error && human && <p className="as-error"><Link to="/support">{t('Contact the support team instead', '改为联系客服团队')}</Link></p>}
        </div>
      )}

      {view === 'chat' && (
        <form className="as-compose" onSubmit={(e) => { e.preventDefault(); send(text); }}>
          <textarea className="input hc-textarea" ref={input} rows={1} value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
            placeholder={role === 'creator' ? t('Ask about the platform or your account…', '问问平台规则或你的账户…') : t('Ask about games, purchases or your account…', '问问游戏、购买或你的账户…')} aria-label={t('Message', '消息')} />
          {busy
            ? <Button type="button" variant="secondary" iconOnly aria-label={t('Stop', '停止')} onClick={() => stop.current?.abort()}><Icon kind="stop" /></Button>
            : <Button type="submit" variant="ink" iconOnly aria-label={t('Send', '发送')} disabled={!text.trim()}><Icon kind="send" /></Button>}
        </form>
      )}
      {view === 'chat' && (
        <p className="as-foot mute">
          {t('The assistant can make mistakes. Check important details on the page it links.', '助手可能出错，重要信息请以它给出的页面为准。')}
          {left !== null && <Fragment> {t('{n} messages left today.', '今天还能提问 {n} 次。', { n: left })}</Fragment>}
        </p>
      )}
    </section>
  );
}

/** The button and its panel. The Creator shell mounts it in the corner for licensed creators; the Play shell puts the
 *  player's button at the end of its bottom dock (the round key-coloured button), so it never covers the dock. The panel
 *  goes to the page's body: the dock is transformed, which would otherwise pin a fixed panel to the dock. */
function Assistant({ role }: { role: Role }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const on = (e: Event) => { if ((e as CustomEvent).detail !== 'assistant') setOpen(false); };
    addEventListener('hc:dock-open', on);
    return () => removeEventListener('hc:dock-open', on);
  }, []);
  useEffect(() => {
    if (!open) return;
    dispatchEvent(new CustomEvent('hc:dock-open', { detail: 'assistant' }));
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    addEventListener('keydown', k);
    document.documentElement.classList.add('as-open');
    return () => { removeEventListener('keydown', k); document.documentElement.classList.remove('as-open'); };
  }, [open]);
  const label = role === 'creator' ? t('Questions? Ask the creator assistant', '有疑问？问问创作助手') : t('Questions? Ask the player assistant', '有疑问？问问玩家助手');
  return (
    <>
      {open && createPortal(<Panel role={role} onClose={() => setOpen(false)} />, document.body)}
      <button type="button" className={(role === 'player' ? 'pl-orb as-orb' : 'as-fab surface-float') + (open ? ' is-open' : '')} aria-expanded={open} aria-label={open ? t('Close the assistant', '关闭助手') : label} title={label} onClick={() => setOpen(!open)}>
        <Icon kind={open ? 'x' : 'ask'} />
      </button>
    </>
  );
}

export default function CreatorAssistant() { return <Assistant role="creator" />; }
export function PlayerAssistant() { return <Assistant role="player" />; }

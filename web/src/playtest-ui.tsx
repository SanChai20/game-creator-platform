// Playtests (src/playtests.js): tester invite page (/playtest/<code>) and Creator console playtest panel.
import { PLAYTEST_TEXT as PLAYTEST_LIMITS } from '../../src/public-text.js';
import { useEffect, useState } from 'react';
import { api, coverProps, date, Fail, matureName, needsIsolation, Link, loginUrl, num, t, useAct, useApp, useData } from './lib';
import { AgeBadge } from './meta-ui';
import { Badge, Button, EmptyState, Field, Icon, Input, Label, Notice, Table, Textarea, keyStyle, setDocumentKeyColor } from './ui';
import { usePlayClock } from './play-clock';
import { Stage, withPlayLang, type Orientation } from './player';
import './follow.css';
import { Sk, SkBtn, Skeleton, SkLines, SkRows, SkT } from './ui/skeleton';

interface Invite {
  title: string; note: string | null; questions: string[]; closes_at: number; open: boolean; full: boolean; owner: boolean;
  game: { slug: string; title: string; tagline: string | null; author: string; age?: number | null; mature?: string[] }; joined: boolean; answered: boolean; cover: string | null;
  mine: { fun: number; answers: string[] } | null;
}

function Survey({ code, questions, mine, onDone }: { code: string; questions: string[]; mine: Invite['mine']; onDone: () => void }) {
  const answered = !!mine;
  const { busy, act } = useAct(), [fun, setFun] = useState(mine?.fun || 0), [answers, setAnswers] = useState<string[]>(() => questions.map((_, i) => mine?.answers[i] || ''));
  const send = () => act('answers', async () => { await api(`/playtests/${code}/answers`, { method: 'PUT', body: { fun, answers } }); onDone(); }, t('Thank you. The creator will read it.', '谢谢！创作者会读到你的反馈。'));
  return (
    <div className="panel" style={{ width: 'min(640px, 100%)' }}>
      <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{answered ? t('Change your answers', '修改你的回答') : t('Tell the creator what you thought', '告诉创作者你的想法')}</h2>
      <div className="hc-col" style={{ gap: 8 }}>
        <b>{t('How much did you enjoy it?', '你玩得开心吗？')}</b>
        <div className="pl-star-pick" role="radiogroup" aria-label={t('How much did you enjoy it?', '你玩得开心吗？')}>
          {[1, 2, 3, 4, 5].map((n) => (
            <button key={n} type="button" role="radio" aria-checked={fun === n} className={fun >= n ? 'on' : ''} onClick={() => setFun(n)} aria-label={t('{n} of 5', '{n}/5', { n })}>
              <Icon kind="star" />
            </button>
          ))}
        </div>
      </div>
      {questions.map((q, i) => (
        <Field key={i} label={q}>
          <Textarea rows={3} maxLength={800} value={answers[i]} onChange={(e) => setAnswers(answers.map((a, j) => (j === i ? e.target.value : a)))} />
        </Field>
      ))}
      <div><Button variant="ink" onClick={() => void send()} disabled={!fun || busy === 'answers'}>{t('Send', '发送')}</Button></div>
      <p className="hc-small">{t('The creator sees your display name with your answers, and how long you played.', '创作者会看到你的显示名称、你的回答以及你玩了多久。')}</p>
    </div>
  );
}

/** /playtest/<code>: centered Key Colour playtest invitation, game stage, and survey. */
export function PlaytestPage({ code }: { code: string }) {
  const { user } = useApp(), { busy, act } = useAct();
  const { data, error, reload } = useData<Invite>(`/playtests/${encodeURIComponent(code)}`);
  const [play, setPlay] = useState<{ url: string; session: string; clock: string | null; orientation: Orientation; controls: unknown } | null>(null);
  const [adultOk, setAdultOk] = useState(false), [adultGate, setAdultGate] = useState(false);
  usePlayClock(play ? play.session : null, play ? play.clock : null);
  useEffect(() => { setAdultOk(false); setAdultGate(false); }, [code]);
  useEffect(() => {
    if (data) {
      document.title = t('Playtest · {game}', '试玩测试 · {game}', { game: data.game.title });
      setDocumentKeyColor(data.game.slug);
    }
  }, [data]);
  if (error && !data) return <div className="pl-task">{error.status === 404 ? <EmptyState title={t('This playtest link does not work', '这个试玩测试链接无效')}>{t('Ask the creator for a new one.', '请向创作者索取新的链接。')}</EmptyState> : <Fail error={error} retry={reload} />}</div>;
  if (!data) return <PlaytestSkeleton />;
  const d = data;
  const mature = d.game.mature || [], adult = mature.length > 0 || (d.game.age ?? 0) >= 18;
  const ks = keyStyle(d.game.slug);
  const joinIt = () => act('join', async () => { await api(`/playtests/${code}/join`, { method: 'POST' }); await reload(); });
  const start = (confirmed = adultOk) => {
    if (adult && !confirmed) { setAdultGate(true); return; }
    setAdultGate(false);
    void act('play', async () => {
      const r = await api<{ url: string; isolated?: boolean; session: string; clock?: string; orientation?: Orientation; controls?: unknown }>(`/playtests/${code}/play`, { method: 'POST', body: adult ? { confirm_mature: true } : {} });
      if (needsIsolation(r.isolated)) return;
      setPlay({ url: withPlayLang(r.url), session: r.session, clock: r.clock || null, orientation: r.orientation || 'any', controls: r.controls ?? null });
    });
  };

  let action;
  if (d.owner) action = <p className="hc-mute">{t('This is your own game. Share this link with your testers; you play the preview in the console.', '这是你自己的游戏。把这个链接分享给测试者；你可以在控制台里玩预览版。')}</p>;
  else if (!user) action = <Button variant="key" size="lg" style={ks} to={loginUrl()}>{t('Sign in to join', '登录后加入')}</Button>;
  else if (!d.joined) action = !d.open ? <p className="hc-mute">{t('This playtest has closed.', '这次试玩测试已结束。')}</p> : d.full ? <p className="hc-mute">{t('This playtest is full.', '这次试玩测试名额已满。')}</p>
    : <Button variant="key" size="lg" style={ks} onClick={() => void joinIt()} disabled={busy === 'join'}>{t('Join the playtest', '加入试玩测试')}</Button>;
  else if (d.open) action = <Button variant="key" size="lg" style={ks} onClick={() => start()} disabled={busy === 'play' || !!play}><Icon kind="play" />{play ? t('Playing', '游玩中') : t('Play the test version', '玩测试版')}</Button>;
  else action = <p className="hc-mute">{t('This playtest has closed. Thank you for testing.', '这次试玩测试已结束，感谢参与。')}</p>;

  return (
    <section className="pl-task">
      <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
        <Badge tone="key" style={ks}>{t('Playtest', '试玩测试')}</Badge>
        {!d.open ? <Badge>{t('Closed', '已结束')}</Badge> : <Badge tone="good">{t('Open until {date}', '开放至 {date}', { date: date(d.closes_at) })}</Badge>}
        {d.joined && <Badge>{t('You are a tester', '你是测试者')}</Badge>}
      </div>

      <h1 className="hc-display">{d.game.title}</h1>
      <p>{t('By {name} · {title}', '{name} 制作 · {title}', { name: d.game.author, title: d.title })}{d.game.tagline ? ` — ${d.game.tagline}` : ''}</p>

      {adult && (
        <Notice tone="bad" title={`${t('Adults only', '仅限成人')}${mature.length ? ` · ${mature.map(matureName).join(' · ')}` : ''}`}>
          {t('Its creator declared that this preview contains content for adults only. You will be asked to confirm that you are 18 or older before it starts.', '作者声明这个预览版本包含仅限成人的内容。开始游玩前，你需要确认自己已年满 18 岁。')}
        </Notice>
      )}

      {play ? (
        <div style={{ width: '100%' }}>
          <Stage poster={d.cover} seed={d.game.slug} url={play.url} orientation={play.orientation} controls={play.controls as never} onQuit={() => setPlay(null)} onSessionEnded={() => setPlay(null)} />
        </div>
      ) : adultGate ? (
        <div className="hc-surface hc-pad hc-col" role="alertdialog" aria-modal="true" style={{ maxWidth: 420, textAlign: 'center', justifyItems: 'center', color: 'var(--text)' }}>
          <AgeBadge age={18} />
          <h3 className="hc-h3">{t('Adults only', '仅限成人')}</h3>
          {mature.length > 0 && <div className="hc-row wrap" style={{ justifyContent: 'center', gap: 6 }}>{mature.map((c) => <Badge key={c} tone="bad">{matureName(c)}</Badge>)}</div>}
          <p className="hc-mute hc-small">{t('Its creator declared that this game contains content for adults only. Continue only if you are 18 or older and want to see it.', '作者声明这款游戏包含仅限成人的内容。仅当你已年满 18 岁并希望观看这些内容时才继续。')}</p>
          <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
            <Button size="sm" variant="ghost" onClick={() => setAdultGate(false)}>{t('Go back', '返回')}</Button>
            <Button size="sm" variant="ink" onClick={() => { setAdultOk(true); start(true); }}>{t('I am 18 or older, continue', '我已年满 18 岁，继续')}</Button>
          </div>
        </div>
      ) : (
        <>
          <div className="pl-gift" style={ks}>
            {d.cover && <img {...coverProps(d.cover)} alt="" loading="lazy" className={adult && !adultOk ? 'mature-blur' : undefined} />}
            <b>{d.game.title}</b>
            <div className="hc-row wrap">
              <span className="hc-tag">{d.title}</span>
              <span className="hc-tag">{d.open ? t('Open until {date}', '开放至 {date}', { date: date(d.closes_at) }) : t('Closed', '已结束')}</span>
              {adult && <AgeBadge age={18} sm />}
            </div>
          </div>

          <div className="hc-row wrap" style={{ justifyContent: 'center' }}>{action}</div>
        </>
      )}

      {d.note && (
        <div className="panel">
          <b>{t('What to try', '请试试这些')}</b>
          <p className="hc-mute" style={{ whiteSpace: 'pre-wrap' }}>{d.note}</p>
        </div>
      )}

      {!d.owner && (
        <p className="hc-small" style={{ maxWidth: 'min(56ch, 100%)' }}>{t('This is a test version that is not finished. Your play counts only toward this test, and the creator sees how you played it.', '这是尚未完成的测试版本。你的游玩只计入本次测试，创作者能看到你的游玩情况。')}</p>
      )}

      {d.joined && d.open && <Survey code={code} questions={d.questions} mine={d.mine} onDone={() => void reload()} />}
      {d.joined && <p className="hc-small"><Link className="hc-link" to="/">{t('Back to the store', '返回商店')}</Link></p>}
    </section>
  );
}

interface PtRow { id: string; code: string; title: string; version: number; seats: number; status: string; created_at: number; closes_at: number; closed_at: number | null; testers: number; answered: number; link: string }
interface PtList { preview_version: number | null; preview_ready: boolean; playtests: PtRow[] }
interface Results {
  playtest: { id: string; title: string; questions: string[]; status: string };
  totals: { testers: number; played: number; answered: number; fun_average: number | null; median_minutes: number };
  events: { name: string; testers: number }[];
  testers: { name: string; joined_at: number; fun: number | null; answers: string[] | null; sessions: number; minutes: number; last_played: number | null; events: { name: string }[] }[];
  link: string;
}

function ResultsView({ pid, pt }: { pid: string; pt: string }) {
  const { data } = useData<Results>(`/console/projects/${pid}/playtests/${pt}`);
  if (!data) return <Skeleton><SkRows n={3} thumb={false} /></Skeleton>;
  const r = data, qs = r.playtest.questions;
  if (!r.testers.length) return <p className="hc-mute hc-small">{t('No testers yet. Share the link.', '还没有测试者，分享链接吧。')}</p>;
  return (
    <div className="hc-col" style={{ gap: 14 }}>
      <p className="hc-small">{t('{n} testers · {played} played · {answered} answered', '{n} 位测试者 · {played} 位玩过 · {answered} 位已回答', { n: num(r.totals.testers), played: num(r.totals.played), answered: num(r.totals.answered) })}{r.totals.fun_average != null ? ` · ${t('enjoyment {n} of 5', '开心度 {n}/5', { n: r.totals.fun_average })}` : ''}{r.totals.played ? ` · ${t('median {n} min', '中位数 {n} 分钟', { n: r.totals.median_minutes })}` : ''}</p>
      {!!r.events.length && <p className="hc-small">{t('Testers who reached each event:', '到达各事件的测试者：')} {r.events.map((e) => `${e.name} ${e.testers}`).join(' · ')}</p>}
      <Table dense>
        <thead><tr><th>{t('Tester', '测试者')}</th><th className="n">{t('Sessions', '次数')}</th><th className="n">{t('Minutes', '分钟')}</th><th className="n">{t('Enjoyment', '开心度')}</th></tr></thead>
        <tbody>{r.testers.map((x, i) => <tr key={i}><td>{x.name}</td><td className="n">{num(x.sessions)}</td><td className="n">{x.minutes}</td><td className="n">{x.fun ? '★'.repeat(x.fun) : '–'}</td></tr>)}</tbody>
      </Table>
      {qs.map((q, i) => {
        const said = r.testers.filter((x) => x.answers?.[i]);
        return (
          <div key={i} className="hc-col" style={{ gap: 6 }}>
            <b className="hc-small">{q}</b>
            {said.length ? <div className="ap-list">{said.map((x, j) => <div key={j}><span><b>{x.name}</b><small>{x.answers![i]}</small></span></div>)}</div> : <p className="hc-small">{t('No answers yet.', '还没有回答。')}</p>}
          </div>
        );
      })}
    </div>
  );
}

/** Skeleton matching PlaytestCard while playtests load or on ProjectSkeleton. */
export const PlaytestCardSkeleton = ({ bare }: { bare?: boolean } = {}) => {
  const body = (
    <>
      <header>
        <h3>{t('Playtests', '试玩测试')}</h3>
        <span className="hc-spacer" />
        <SkBtn size="sm" w={120} />
      </header>
      <p>{t('Invite real players to your preview with a link, ask them a few questions, and see how each of them played. Their play never counts toward the live game.', '用链接邀请真实玩家试玩你的预览版，问他们几个问题，并查看每个人的游玩情况。他们的游玩不会计入线上游戏。')}</p>
    </>
  );
  return bare ? <section className="ap-panel" aria-hidden="true">{body}</section> : <Skeleton className="ap-panel">{body}</Skeleton>;
};

/** The Creator console panel: open a playtest on the preview, share its link, and read results. */
export function PlaytestCard({ id }: { id: string }) {
  const { toast } = useApp(), { busy, act } = useAct();
  const { data, reload } = useData<PtList>(`/console/projects/${id}/playtests`);
  const [form, setForm] = useState<{ title: string; note: string; questions: string; seats: string; days: string } | null>(null), [show, setShow] = useState<string | null>(null);
  if (!data) return <PlaytestCardSkeleton />;
  const openOne = data.playtests.find((x) => x.status === 'open');
  const questions = (form?.questions || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const invalidQuestions = questions.length > PLAYTEST_LIMITS.questions || questions.some((line) => line.length > PLAYTEST_LIMITS.question);
  const create = () => form && act('pt', async () => {
    await api(`/console/projects/${id}/playtests`, { body: { title: form.title, note: form.note, questions, seats: Number(form.seats) || 50, days: Number(form.days) || 7 } });
    setForm(null); await reload();
  }, t('The playtest is open. Share its link with your testers.', '试玩测试已开放，把链接分享给测试者吧。'));
  const close = (pt: string) => act('ptc', async () => { await api(`/console/projects/${id}/playtests/${pt}/close`, { method: 'POST' }); await reload(); }, t('The playtest is closed.', '试玩测试已结束。'));
  const copy = async (s: string) => { try { await navigator.clipboard.writeText(s); toast(t('Link copied.', '链接已复制。')); } catch { toast(t('Copying is blocked here. Select the text and copy it.', '此处无法复制，请选中文本后手动复制。'), true); } };

  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Playtests', '试玩测试')}</h3>
        <span className="hc-spacer" />
        {openOne ? <Badge tone="good">{t('Open', '进行中')}</Badge>
          : (!form && data.preview_ready && <Button size="sm" variant="primary" onClick={() => setForm({ title: '', note: '', questions: '', seats: '50', days: '7' })}>{t('Open a playtest', '开放试玩测试')}</Button>)}
      </header>

      <p>{t('Invite real players to your preview with a link, ask them a few questions, and see how each of them played. Their play never counts toward the live game.', '用链接邀请真实玩家试玩你的预览版，问他们几个问题，并查看每个人的游玩情况。他们的游玩不会计入线上游戏。')}</p>

      {!openOne && !form && !data.preview_ready && (
        <p className="hc-small">{data.preview_version ? t('The preview has to pass verification first.', '预览版需要先通过验证。') : t('Deploy a preview first: testers play the preview version.', '请先部署预览版：测试者玩的是预览版本。')}</p>
      )}

      {form && (
        <div className="ap-form">
          <Field label={t('Title', '标题')} help={t('A short name for this round of testing. Testers see it on the invite page.', '这一轮测试的简短名称。测试者会在邀请页面上看到它。')}><Input value={form.title} maxLength={80} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder={t('Title, such as Level 2 balance', '标题，例如：第 2 关平衡性')} autoFocus /></Field>
          <Field label={t('What to try', '请试试这些')} help={t('Instructions shown to testers before they play, such as which level to reach or what to look out for.', '测试者开始游玩前看到的说明，例如要玩到哪一关、留意哪些地方。')}><Textarea rows={3} maxLength={600} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder={t('What should testers try?', '想请测试者试试什么？')} /></Field>
          <Field label={t('Questions', '问题')} hint={t('Up to {count} lines, {max} characters per line.', '最多 {count} 行，每行最多 {max} 个字符。', { count: PLAYTEST_LIMITS.questions, max: PLAYTEST_LIMITS.question })} help={t('Asked when a tester finishes. Write one question per line, up to 5. You read their answers here.', '测试者结束游玩时会被问到。每行写一个问题，最多 5 个。你可以在这里查看他们的回答。')}><Textarea rows={3} maxLength={PLAYTEST_LIMITS.questions * (PLAYTEST_LIMITS.question + 1) - 1} aria-invalid={invalidQuestions} value={form.questions} onChange={(e) => setForm({ ...form, questions: e.target.value })} placeholder={t('Questions for afterwards, one per line (up to 5)', '结束后要问的问题，每行一个（最多 5 个）')} /></Field>
          <div className="hc-row wrap">
            <label className="hc-row hc-small"><Label help={t('How many players can join through the link, up to 500. The playtest is full after that.', '最多可通过链接加入的玩家人数，上限 500。满员后无法再加入。')}>{t('Testers', '测试者')}</Label><Input mono inputMode="numeric" value={form.seats} onChange={(e) => setForm({ ...form, seats: e.target.value.replace(/[^0-9]/g, '') })} style={{ width: 88 }} /></label>
            <label className="hc-row hc-small"><Label help={t('How long the playtest stays open, from 1 to 30 days. You can close it early.', '试玩测试开放的天数，可设 1 到 30 天。你也可以提前关闭。')}>{t('Days', '天数')}</Label><Input mono inputMode="numeric" value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value.replace(/[^0-9]/g, '') })} style={{ width: 78 }} /></label>
          </div>
          <div className="hc-row"><Button size="sm" variant="primary" onClick={() => void create()} disabled={busy === 'pt' || invalidQuestions || !form.title.trim()}>{t('Open', '开放')}</Button><Button size="sm" variant="ghost" onClick={() => setForm(null)}>{t('Cancel', '取消')}</Button></div>
        </div>
      )}

      {data.playtests.length > 0 && (
        <div className="hc-col" style={{ gap: 14 }}>
          {data.playtests.map((x) => (
            <div key={x.id} className="hc-col" style={{ gap: 10, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
              <div className="hc-row" style={{ justifyContent: 'space-between' }}>
                <b>{x.title}</b>
                {x.status === 'open' ? <Badge tone="good">{t('Open until {date}', '开放至 {date}', { date: date(x.closes_at) })}</Badge> : <Badge>{t('Closed', '已结束')}</Badge>}
              </div>
              <span className="hc-small">{t('Preview v{n}', '预览版 v{n}', { n: x.version })} · {t('{n} of {seats} testers', '{n}/{seats} 位测试者', { n: num(x.testers), seats: num(x.seats) })}{x.status !== 'open' ? ` · ${t('closed {date}', '{date} 结束', { date: date(x.closed_at || x.closes_at) })}` : ''}</span>
              {x.status === 'open' && (
                <div className="hc-row wrap">
                  <Input style={{ flex: '1 1 220px' }} mono readOnly value={x.link} onFocus={(e) => e.target.select()} aria-label={t('Invite link', '邀请链接')} />
                  <Button size="sm" onClick={() => void copy(x.link)}><Icon kind="copy" />{t('Copy', '复制')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => void close(x.id)} disabled={busy === 'ptc'}>{t('Close', '结束')}</Button>
                </div>
              )}
              <div><Button size="sm" variant="ghost" onClick={() => setShow(show === x.id ? null : x.id)}>{show === x.id ? t('Hide results', '隐藏结果') : t('Results', '结果')}</Button></div>
              {show === x.id && <ResultsView pid={id} pt={x.id} />}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export const PlaytestSkeleton = () => (
  <Skeleton className="pl-task">
    <div className="hc-row wrap" style={{ justifyContent: 'center' }}><Sk kind="tag" className="sk-badge" /><Sk kind="tag" w={120} className="sk-badge" /></div>
    <h1 className="hc-display"><SkT w={280} /><span className="pl-secondary-sk-line"><br /><SkT w={185} /></span></h1>
    <p><SkT w={240} /><span className="pl-secondary-sk-line"><br /><SkT w={195} /></span></p>
    <div className="pl-gift"><b><SkT w="72%" /></b><div className="hc-row wrap"><Sk kind="tag" className="sk-badge" /><Sk kind="tag" className="sk-badge" w={112} /></div></div>
    <div className="hc-row wrap" style={{ justifyContent: 'center' }}><SkBtn size="lg" w={196} /></div>
    <p className="hc-small" style={{ maxWidth: 'min(56ch, 100%)' }}><SkLines w="min(340px, 100%)" /></p>
  </Skeleton>
);

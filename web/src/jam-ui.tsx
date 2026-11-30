// Game jams and festivals (src/jams.js): the jams page (/jams) with the host form, one event's page (/jams/<slug>)
// with its entries, the entry picker, voting and the results, and the store's shelf for the featured event.
import { useEffect, useState, type ReactNode } from 'react';
import { api, date, Fail, GameTile, getLang, Link, loginUrl, navigate, num, t, useAct, useApp, useData, type GameCard } from './lib';
import { Badge, Button, Card, EmptyState, Field, Input, Label, PageHeader, Segmented, Textarea } from './ui';
import { SectionHead, Shelf } from './store';
import './follow.css';
import { SkGame } from './skeletons';
import { Sk, SkBtn, Skeleton, SkLines, SkT } from './ui/skeleton';

type Phase = 'upcoming' | 'entries' | 'voting' | 'results' | 'running' | 'ended' | 'cancelled';
interface Jam {
  id: string; slug: string; kind: 'jam' | 'festival'; title: string; description: string | null; theme: string | null; theme_hidden: boolean;
  criteria: string[]; new_only: boolean; starts_at: number; ends_at: number; voting_ends_at: number | null; featured: boolean;
  host: { id: string; name: string }; phase: Phase; is_host: boolean; entries?: number;
}
interface Entry { game: GameCard; entrant: string; voters: number; mine: boolean; my_scores?: Record<string, number> | null; played?: boolean; scores?: Record<string, number>; overall?: number | null; rank?: number | null }

const phaseLabel = (j: Jam) => ({
  upcoming: t('Starts {date}', '{date} 开始', { date: date(j.starts_at) }),
  entries: t('Entries open until {date}', '投稿截止 {date}', { date: date(j.ends_at) }),
  voting: t('Voting until {date}', '投票截止 {date}', { date: date(j.voting_ends_at || j.ends_at) }),
  results: t('Results are in', '结果已出炉'),
  running: t('On now, until {date}', '进行中，至 {date}', { date: date(j.ends_at) }),
  ended: t('Ended', '已结束'),
  cancelled: t('Cancelled', '已取消'),
}[j.phase]);
const tone = (p: Phase) => (p === 'entries' || p === 'voting' || p === 'running' ? 'good' : p === 'upcoming' ? 'accent' : undefined);

function JamRow({ j }: { j: Jam }) {
  return (
    <Link to={`/jams/${j.slug}`} className="jam-row surface">
      <div className="grow stack s">
        <div className="row wrap-row"><b>{j.title}</b>{j.featured && <Badge tone="accent">{t('HearthCade event', 'HearthCade 官方活动')}</Badge>}<Badge>{j.kind === 'festival' ? t('Festival', '游戏节') : t('Jam', '游戏创作节')}</Badge></div>
        <span className="dim fs-sm">{j.theme ? t('Theme: {theme}', '主题：{theme}', { theme: j.theme }) + ' · ' : ''}{t('Hosted by {name}', '主办：{name}', { name: j.host.name })} · {j.entries === 1 ? t('1 entry', '1 个参赛作品') : t('{n} entries', '{n} 个参赛作品', { n: num(j.entries || 0) })}</span>
      </div>
      <Badge tone={tone(j.phase)}>{phaseLabel(j)}</Badge>
    </Link>
  );
}

const toLocal = (ms: number) => { const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
const fromLocal = (s: string) => new Date(s).getTime();

function HostForm({ onDone }: { onDone: (slug: string) => void }) {
  const { busy, act } = useAct(), day = 86400000, start = Math.ceil(Date.now() / 3600000) * 3600000 + day;
  const [f, setF] = useState({ kind: 'jam' as 'jam' | 'festival', title: '', theme: '', description: '', criteria: [t('Fun', '趣味性'), t('Originality', '原创性'), t('Presentation', '表现力'), t('Theme', '主题')].join('\n'), starts: toLocal(start), ends: toLocal(start + 2 * day), voting: toLocal(start + 9 * day), new_only: true });
  const go = () => act('host', async () => {
    const r = await api<{ slug: string }>('/jams', { body: { kind: f.kind, title: f.title, theme: f.theme, description: f.description, criteria: f.criteria.split('\n').map((x) => x.trim()).filter(Boolean), starts_at: fromLocal(f.starts), ends_at: fromLocal(f.ends), voting_ends_at: f.kind === 'jam' ? fromLocal(f.voting) : undefined, new_only: f.new_only } });
    onDone(r.slug);
  }, t('Your event is up.', '活动已发布。'));
  return (
    <Card title={t('Host an event', '主办活动')} pad>
      <div className="stack s">
        <Segmented value={f.kind} onChange={(k) => setF({ ...f, kind: k })} options={[['jam', t('Jam', '游戏创作节')], ['festival', t('Festival', '游戏节')]]} />
        <p className="mute fs-sm">{f.kind === 'jam' ? t('A jam has a theme, kept secret until it starts. Creators make a game for it, then players who played the entries score them on your criteria.', '游戏创作节有一个主题，开始前保密。创作者为它制作游戏，然后玩过参赛作品的玩家按你的评分项打分。') : t('A festival shows live and coming soon games together for a few days, with no voting.', '游戏节会在几天内集中展示已上线和即将推出的游戏，不设投票。')}</p>
        <Field label={t('Title', '标题')} help={t('The name of the event, shown on the events page and on every entry.', '活动名称，会显示在活动页面和每个参赛作品上。')}><Input value={f.title} maxLength={80} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder={t('Title', '标题')} /></Field>
        {f.kind === 'jam' && <Field label={t('Theme', '主题')} help={t('The idea every entry is built around, such as Only one button. It stays hidden until the jam starts, so nobody gets a head start.', '所有参赛作品围绕的创意，例如“只有一个按钮”。活动开始前保密，这样谁都不会提前准备。')}><Input value={f.theme} maxLength={80} onChange={(e) => setF({ ...f, theme: e.target.value })} placeholder={t('Theme (hidden until it starts)', '主题（开始前隐藏）')} /></Field>}
        <Field label={t('Description', '说明')} help={t('Shown on the event page from the moment it is published: the rules, any prizes, and anything else entrants should know.', '活动发布后即显示在活动页面上：规则、奖品以及参与者需要知道的其他事项。')}><Textarea rows={3} maxLength={2000} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder={t('Rules, prizes, anything entrants should know', '规则、奖品以及参与者需要知道的事')} /></Field>
        <div className="row wrap-row">
          <label className="stack s fs-sm"><Label help={f.kind === 'jam' ? t('When the theme is revealed and creators can start entering games. In your local time.', '公布主题、创作者可以开始投稿的时间。按你的当地时间。') : t('When the festival opens to players. In your local time.', '游戏节向玩家开放的时间。按你的当地时间。')}>{t('Starts', '开始')}</Label><Input type="datetime-local" value={f.starts} onChange={(e) => setF({ ...f, starts: e.target.value })} /></label>
          <label className="stack s fs-sm"><Label help={f.kind === 'jam' ? t('The last moment a creator can enter a game. Voting starts right after.', '创作者投稿的截止时间。投票随即开始。') : t('When the festival closes. Games stay on the platform afterwards.', '游戏节结束的时间。结束后游戏仍会留在平台上。')}>{f.kind === 'jam' ? t('Entries close', '投稿截止') : t('Ends', '结束')}</Label><Input type="datetime-local" value={f.ends} onChange={(e) => setF({ ...f, ends: e.target.value })} /></label>
          {f.kind === 'jam' && <label className="stack s fs-sm"><Label help={t('When scoring ends and the results are published. Only players who played an entry can score it.', '评分结束并公布结果的时间。只有玩过参赛作品的玩家才能为其打分。')}>{t('Voting closes', '投票截止')}</Label><Input type="datetime-local" value={f.voting} onChange={(e) => setF({ ...f, voting: e.target.value })} /></label>}
        </div>
        {f.kind === 'jam' && <>
          <label className="stack s fs-sm"><Label help={t('What players score each entry on, such as Fun or Use of theme. Each criterion is scored 1 to 5 and the averages decide the ranking.', '玩家为每个参赛作品打分的维度，例如“趣味性”或“主题契合度”。每项打 1 到 5 分，平均分决定排名。')}>{t('Criteria, one per line (up to 5)', '评分项，每行一个（最多 5 个）')}</Label><Textarea rows={4} value={f.criteria} onChange={(e) => setF({ ...f, criteria: e.target.value })} /></label>
          <label className="row fs-sm"><input type="checkbox" checked={f.new_only} onChange={(e) => setF({ ...f, new_only: e.target.checked })} /><Label help={t('When on, only games created after the jam starts can be entered, so older games cannot join.', '开启后，只有活动开始后创建的游戏才能投稿，已有的旧游戏不能参加。')}>{t('Only games made for the jam', '只接受为本次活动制作的游戏')}</Label></label>
        </>}
        <div><Button variant="primary" onClick={() => void go()} disabled={busy === 'host' || !f.title.trim() || (f.kind === 'jam' && !f.theme.trim())}>{t('Publish event', '发布活动')}</Button></div>
      </div>
    </Card>
  );
}

/** /jams: what is on and coming, the latest results, and the host form for licensed creators. */
export function JamsPage() {
  const { user } = useApp();
  const { data, error, reload } = useData<{ current: Jam[]; past: Jam[] }>('/jams');
  const [host, setHost] = useState(false);
  useEffect(() => { document.title = t('Jams and festivals', '游戏创作节与游戏节'); }, []);
  if (error && !data) return <div className="wrap page"><Fail error={error} retry={reload} /></div>;
  const canHost = !!user && (user.creator || user.role === 'admin');
  return (
    <div className="wrap page stack l">
      <JamsHead actions={canHost && !host ? <Button size="sm" onClick={() => setHost(true)}>{t('Host an event', '主办活动')}</Button> : undefined} />
      {host && <HostForm onDone={(slug) => navigate(`/jams/${slug}`)} />}
      {!data ? <Skeleton className="stack l"><JamsListSkeleton /></Skeleton> : <>
        <section className="stack">
          <SectionHead title={t('On now and coming up', '进行中与即将开始')} />
          {data.current.length ? <div className="stack s">{data.current.map((j) => <JamRow key={j.id} j={j} />)}</div> : <EmptyState title={t('Nothing on right now', '目前没有活动')}>{t('Check back soon, or host one.', '稍后再来看看，或者自己主办一个。')}</EmptyState>}
        </section>
        {!!data.past.length && <section className="stack">
          <SectionHead title={t('Recently ended', '最近结束')} />
          <div className="stack s">{data.past.map((j) => <JamRow key={j.id} j={j} />)}</div>
        </section>}
      </>}
    </div>
  );
}

/** A criterion's name: the platform's default criteria (set when a host gives none) read in the player's language. */
const critName = (c: string) => ({ Fun: t('Fun', '趣味性'), Originality: t('Originality', '原创性'), Presentation: t('Presentation', '表现力'), Theme: t('Theme', '主题') } as Record<string, string>)[c] ?? c;

function VoteBox({ slug, e, criteria, onDone }: { slug: string; e: Entry; criteria: string[]; onDone: () => void }) {
  const { busy, act } = useAct(), [s, setS] = useState<Record<string, number>>(e.my_scores || {});
  const done = criteria.every((c) => s[c]);
  const send = () => act('vote:' + e.game.id, async () => { await api(`/jams/${slug}/votes/${e.game.id}`, { method: 'PUT', body: { scores: s } }); onDone(); }, t('Vote saved.', '投票已保存。'));
  return (
    <div className="stack s jam-vote surface-sub">
      {criteria.map((c) => (
        <div key={c} className="row"><span className="fs-sm grow">{critName(c)}</span>
          <span className="row pt-fun" role="radiogroup" aria-label={critName(c)}>{[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" role="radio" aria-checked={s[c] === n} className={(s[c] || 0) >= n ? 'on' : ''} onClick={() => setS({ ...s, [c]: n })} aria-label={t('{n} of 5', '{n}/5', { n })}>★</button>)}</span>
        </div>
      ))}
      <div><Button size="sm" variant="primary" onClick={() => void send()} disabled={!done || busy === 'vote:' + e.game.id}>{e.my_scores ? t('Update vote', '更新投票') : t('Vote', '投票')}</Button></div>
    </div>
  );
}

interface Pick { id: string; slug?: string; title: string; reason?: 'not_live' | 'too_old' | 'mature' | 'hidden' }
interface JamData { jam: Jam; entries: Entry[]; eligible?: Pick[]; blocked?: Pick[]; my_entries?: number; limits: { min_votes: number; entries_per_creator: number } }

/** Why one of the viewer's games cannot enter yet, and what to do about it. */
const whyNot = (j: Jam, r: Pick['reason']) => ({
  not_live: j.kind === 'festival' ? t('Publish it, or put up its coming soon page, to enter it.', '发布它，或开启它的即将推出页面，即可参加。') : t('Publish it first: voters play the live version.', '请先发布：投票者玩的是线上版本。'),
  too_old: t('Made before the jam started. This jam takes only games made for it.', '在活动开始前创建。本活动只接受为它新做的游戏。'),
  mature: t('Adults-only games cannot be entered.', '成人向游戏不能参加。'),
  hidden: t('Hidden from the store, so it cannot be entered.', '已从商店隐藏，不能参加。'),
}[r || 'not_live']);

/**
 * How to take part, at the top of the event page: signed out, a sign-in button; with a game that can enter, the
 * picker; otherwise the steps that get a game there (a creator license, a new game, publishing it), never nothing.
 */
function EnterCard({ slug, data, open, reload }: { slug: string; data: JamData; open: boolean; reload: () => Promise<unknown> | void }) {
  const { user } = useApp(), { busy, act } = useAct();
  const [pick, setPick] = useState('');
  const j = data.jam;
  if (j.phase === 'cancelled' || j.phase === 'ended' || j.phase === 'results' || j.phase === 'voting') return null;
  const title = j.kind === 'festival' ? t('Show your game in this festival', '让你的游戏参加本游戏节') : t('Take part in this jam', '参加本次游戏创作节');
  if (!open) return (
    <Card pad className="jam-enter"><div className="stack s">
      <b className="jam-enter-h">{title}</b>
      <p className="mute">{t('Entries open {date}. The theme is revealed then: make a new game for it and enter it here.', '{date} 开放投稿，届时公布主题：为它做一款新游戏，然后在这里参加。', { date: date(j.starts_at) })}</p>
      {!user?.makes_games && <div className="row wrap-row"><Button to="/license" variant="primary">{t('Get a creator license', '获取创作者许可证')}</Button><span className="dim fs-sm">{t('You need one to publish a game.', '发布游戏需要许可证。')}</span></div>}
    </div></Card>
  );
  if (!user) return (
    <Card pad className="jam-enter"><div className="stack s">
      <b className="jam-enter-h">{title}</b>
      <p className="mute">{t('Sign in to enter one of your games, or to vote on the entries.', '登录后即可用你的游戏参加，或为参赛作品投票。')}</p>
      <div><Button to={loginUrl()} variant="primary">{t('Sign in', '登录')}</Button></div>
    </div></Card>
  );
  const max = data.limits.entries_per_creator, mine = data.my_entries || 0, eligible = data.eligible || [], blocked = data.blocked || [];
  const enter = () => act('enter', async () => { await api(`/jams/${slug}/entries`, { body: { project: pick } }); setPick(''); await reload(); }, t('Your game is in.', '你的游戏已参加。'));
  return (
    <Card pad className="jam-enter"><div className="stack">
      <div className="stack xs">
        <b className="jam-enter-h">{title}</b>
        <span className="mute fs-sm">{mine ? t('You have {n} of {max} entries in.', '你已提交 {n} 个参赛作品（最多 {max} 个）。', { n: mine, max }) : t('Each creator can enter up to {max} games.', '每位创作者最多可提交 {max} 款游戏。', { max })}</span>
      </div>
      {mine >= max ? null : eligible.length ? (
        <div className="row wrap-row">
          <select className="input" value={pick} onChange={(e) => setPick(e.target.value)} aria-label={t('Your game', '你的游戏')}><option value="">{t('Choose one of your games', '选择你的一款游戏')}</option>{eligible.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}</select>
          <Button variant="primary" onClick={() => void enter()} disabled={!pick || busy === 'enter'}>{t('Enter this game', '用这款游戏参加')}</Button>
        </div>
      ) : (
        <ol className="jam-steps">
          {!user.makes_games && <li><b>{t('Get a creator license.', '获取创作者许可证。')}</b> <Link className="sig" to="/license">{t('See the licenses', '查看许可证')}</Link></li>}
          <li><b>{j.kind === 'jam' && j.new_only ? t('Make a new game for the jam.', '为本次活动做一款新游戏。') : t('Make a game.', '做一款游戏。')}</b> {t('Your agent builds it; it appears in Your games.', '由你的智能体制作，完成后会出现在「我的游戏」里。')} <Link className="sig" to={user.makes_games ? '/console' : '/create'}>{user.makes_games ? t('Open Your games', '打开我的游戏') : t('How creating works', '了解如何创作')}</Link></li>
          <li><b>{j.kind === 'festival' ? t('Publish it, or put up its coming soon page.', '发布它，或开启它的即将推出页面。') : t('Publish it.', '发布它。')}</b> {t('Then come back here: it shows in the picker.', '然后回到这里，它就会出现在选择列表中。')}</li>
        </ol>
      )}
      {mine < max && !!blocked.length && <div className="stack xs">
        <span className="dim fs-sm">{t('Your games that cannot enter yet', '你暂时不能参加的游戏')}</span>
        <ul className="jam-blocked">{blocked.slice(0, 6).map((g) => <li key={g.id}><Link to={`/console/p/${g.id}`}>{g.title}</Link><span className="dim fs-sm">{whyNot(j, g.reason)}</span></li>)}</ul>
      </div>}
    </div></Card>
  );
}

/** /jams/<slug>: one event. */
export function JamPage({ slug }: { slug: string }) {
  const { user } = useApp(), { busy, act } = useAct();
  const { data, error, loading, reload } = useData<JamData>(`/jams/${encodeURIComponent(slug)}`);
  useEffect(() => { if (data) document.title = data.jam.title; }, [data]);
  if (error && !data) return <div className="wrap page">{error.status === 404 ? <EmptyState title={t('No such event', '找不到该活动')} action={<Button to="/jams">{t('All jams and festivals', '全部活动')}</Button>} /> : <Fail error={error} retry={reload} />}</div>;
  if (loading || !data) return <JamSkeleton />;
  const j = data.jam, open = j.kind === 'festival' ? j.phase === 'upcoming' || j.phase === 'running' : j.phase === 'entries';
  const leave = (pid: string) => act('leave', async () => { await api(`/jams/${slug}/entries/${pid}`, { method: 'DELETE' }); await reload(); }, t('Entry withdrawn.', '已撤回参赛。'));
  const cancel = () => act('cancel', async () => { await api(`/jams/${slug}`, { method: 'DELETE' }); await reload(); }, t('The event is cancelled.', '活动已取消。'));
  return (
    <div className="wrap page stack l">
      <div className="stack s">
        <PageHeader eyebrow={j.kind === 'festival' ? t('Festival', '游戏节') : t('Game jam', '游戏创作节')} title={j.title} sub={t('Hosted by {name}', '主办：{name}', { name: j.host.name })} />
        <div className="row wrap-row"><Badge tone={tone(j.phase)}>{phaseLabel(j)}</Badge>{j.featured && <Badge tone="accent">{t('HearthCade event', 'HearthCade 官方活动')}</Badge>}</div>
      </div>
      <EnterCard slug={slug} data={data} open={open} reload={reload} />
      {j.kind === 'jam' && <Card pad><div className="stack s">
        <span className="dim fs-sm">{t('Theme', '主题')}</span>
        <b className="jam-theme">{j.theme ?? t('Revealed when the jam starts', '活动开始时公布')}</b>
        {j.is_host && j.phase === 'upcoming' && <span className="dim fs-sm">{t('Only you can see the theme until the jam starts.', '活动开始前只有你能看到主题。')}</span>}
      </div></Card>}
      <Card pad><div className="stack s">
        {j.description && <p className="pt-note">{j.description}</p>}
        <ul className="mute fs-sm jam-dates">
          <li>{t('Starts {date}', '{date} 开始', { date: date(j.starts_at) })}</li>
          <li>{j.kind === 'jam' ? t('Entries close {date}', '{date} 投稿截止', { date: date(j.ends_at) }) : t('Ends {date}', '{date} 结束', { date: date(j.ends_at) })}</li>
          {j.voting_ends_at && <li>{t('Voting closes {date}', '{date} 投票截止', { date: date(j.voting_ends_at) })}</li>}
          {j.kind === 'jam' && <li>{t('Scored on: {list}', '评分项：{list}', { list: j.criteria.map(critName).join(getLang() === 'zh' || getLang() === 'zh-TW' || getLang() === 'ja' ? '、' : ', ') })}</li>}
          {j.kind === 'jam' && j.new_only && <li>{t('Only games created after the jam starts can enter.', '只有活动开始后创建的游戏才能参加。')}</li>}
          {j.kind === 'jam' && <li>{t('Only players who played a game can vote on it. An entry needs {n} voters to be ranked.', '只有玩过游戏的玩家才能为它投票。参赛作品需要 {n} 位投票者才会进入排名。', { n: data.limits.min_votes })}</li>}
        </ul>
        {j.is_host && j.phase !== 'results' && j.phase !== 'ended' && j.phase !== 'cancelled' && <div><Button size="sm" variant="ghost" onClick={() => void cancel()} disabled={busy === 'cancel'}>{t('Cancel event', '取消活动')}</Button></div>}
      </div></Card>
      <section className="stack">
        <SectionHead title={j.phase === 'results' ? t('Results', '结果') : t('Entries', '参赛作品')} note={data.entries.length === 1 ? t('1 entry', '1 个参赛作品') : t('{n} entries', '{n} 个参赛作品', { n: num(data.entries.length) })} />
        {!data.entries.length ? <p className="mute">{t('No entries yet.', '还没有参赛作品。')}</p> : (
          <div className="grid browse-grid">{data.entries.map((e) => (
            <div key={e.game.id} className="stack s">
              {e.rank != null && <b className="jam-rank">#{e.rank}</b>}
              <GameTile g={e.game} />
              {j.phase === 'results' && <span className="dim fs-sm">{e.overall != null ? `${e.overall.toFixed(2)} · ` : ''}{t('{n} voters', '{n} 位投票者', { n: num(e.voters) })}{e.scores && Object.keys(e.scores).length ? ` · ${j.criteria.map((c) => `${critName(c)} ${e.scores![c]?.toFixed(1) ?? '–'}`).join(' · ')}` : ''}</span>}
              {j.phase === 'voting' && !e.mine && user && (e.played ? <VoteBox slug={slug} e={e} criteria={j.criteria} onDone={() => void reload()} /> : <span className="dim fs-sm">{t('Play it to vote.', '玩过后即可投票。')}</span>)}
              {j.phase === 'voting' && e.mine && <span className="dim fs-sm">{t('{n} voters so far', '目前 {n} 位投票者', { n: num(e.voters) })}</span>}
              {open && e.mine && <button type="button" className="linkish fs-sm" onClick={() => void leave(e.game.id)} disabled={busy === 'leave'}>{t('Withdraw', '撤回')}</button>}
            </div>
          ))}</div>
        )}
      </section>
    </div>
  );
}

/** The store's shelf for the featured event that is on now. Hidden when there is none or it has no games yet. */
export function JamShelf() {
  const { data } = useData<{ jam: Jam | null; games: GameCard[] }>('/jams/featured');
  if (!data?.jam || !data.games.length) return null;
  const j = data.jam;
  return <Shelf title={j.title} note={j.kind === 'jam' ? (j.theme ? t('Game jam · theme: {theme}', '游戏创作节 · 主题：{theme}', { theme: j.theme }) : t('Game jam', '游戏创作节')) : t('Festival · until {date}', '游戏节 · 至 {date}', { date: date(j.ends_at) })} to={`/jams/${j.slug}`} games={data.games} />;
}

/** The console's way into jams and festivals: the events taking entries now, each with its way in, and the full list. */
export function ConsoleJams() {
  const { data } = useData<{ current: Jam[]; past: Jam[] }>('/jams');
  if (!data) return <ConsoleJamsSkeleton />;
  const open = data.current.filter((j) => j.phase === 'entries' || j.phase === 'running' || j.phase === 'upcoming').slice(0, 4);
  return (
    <Card title={t('Jams and festivals', '游戏创作节与游戏节')} aside={<Link className="sig fs-sm" to="/jams">{t('All events', '全部活动')} →</Link>} pad>
      {open.length ? <div className="stack s">{open.map((j) => (
        <div key={j.id} className="row wrap-row jam-c-row">
          <div className="stack xs grow"><b>{j.title}</b><span className="dim fs-sm">{(j.kind === 'festival' ? t('Festival', '游戏节') : t('Game jam', '游戏创作节')) + ' · ' + phaseLabel(j)}</span></div>
          <Button to={`/jams/${j.slug}`} size="sm" variant={j.phase === 'upcoming' ? undefined : 'primary'}>{j.phase === 'upcoming' ? t('See details', '查看详情') : t('Enter a game', '参加活动')}</Button>
        </div>
      ))}</div> : <p className="mute fs-sm">{t('No event is taking entries right now. When a jam or festival opens, it shows here with a button to enter your game.', '目前没有活动在接受投稿。有游戏创作节或游戏节开放时，会在这里显示，并附有参加按钮。')}</p>}
    </Card>
  );
}

const JamsHead = ({ actions }: { actions?: ReactNode }) => <PageHeader eyebrow={t('Events', '活动')} title={t('Jams and festivals', '游戏创作节与游戏节')} sub={t('Make a game on a theme in a few days, or find new games together for a festival.', '在几天内围绕主题制作游戏，或在游戏节一起发现新游戏。')} actions={actions} />;
/** The events on now, as JamRow draws them, with their words on the way. */
const JamsListSkeleton = () => (
  <section className="stack">
    <SectionHead title={t('On now and coming up', '进行中与即将开始')} />
    <div className="stack s">{[0, 1].map((i) => (
      <div key={i} className="jam-row surface">
        <div className="grow stack s"><div className="row wrap-row"><b><SkT w={[180, 240][i]} /></b><Sk kind="tag" className="sk-badge" /></div><span className="dim fs-sm"><SkT w={[300, 260][i]} /></span></div>
        <Sk kind="tag" className="sk-badge" style={{ width: 80 }} />
      </div>
    ))}</div>
  </section>
);
/** /jams while the app starts or the events load. */
export const JamsSkeleton = () => <Skeleton className="wrap page stack l"><JamsHead /><JamsListSkeleton /></Skeleton>;

/** /jams/<slug> while it loads: the header and its badges, the entry panel, the theme, the rules and the entries. */
export const JamSkeleton = () => (
  <Skeleton className="wrap page stack l">
    <div className="stack s">
      <PageHeader eyebrow={<SkT w={70} />} title={<SkT w={360} />} sub={<SkT w={170} />} />
      <div className="row wrap-row"><Sk kind="tag" className="sk-badge" style={{ width: 110 }} /></div>
    </div>
    <Card pad className="jam-enter"><div className="stack s"><b className="jam-enter-h"><SkT w={220} /></b><p className="mute"><SkLines lines={2} /></p><div><SkBtn w={90} /></div></div></Card>
    <Card pad><div className="stack s"><span className="dim fs-sm">{t('Theme', '主题')}</span><b className="jam-theme"><SkT w={200} /></b></div></Card>
    <Card pad><div className="stack s"><p className="pt-note"><SkLines lines={2} /></p><ul className="mute fs-sm jam-dates">{[150, 170, 160, 220].map((w, k) => <li key={k}><SkT w={w} /></li>)}</ul></div></Card>
    <section className="stack">
      <SectionHead title={t('Entries', '参赛作品')} note={<SkT w={70} />} />
      <div className="grid browse-grid">{[0, 1, 2, 3].map((i) => <div key={i} className="stack s"><SkGame /></div>)}</div>
    </section>
  </Skeleton>
);

/** The console's events card while the events load. */
export const ConsoleJamsSkeleton = () => <Card title={t('Jams and festivals', '游戏创作节与游戏节')} aside={<span className="sig fs-sm">{t('All events', '全部活动')} →</span>} pad><p className="mute fs-sm"><SkLines lines={2} /></p></Card>;

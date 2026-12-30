// Game jams and festivals (src/jams.js, src/jam-prizes.ts): /jams, /jams/<slug>, store featured banner, and Creator console widget.
import { JAM_TEXT as JAM_LIMITS } from '../../src/public-text.js';
import { useEffect, useState, type CSSProperties } from 'react';
import { api, date, dateTime, Fail, GameTile, usd, getLang, LANGS, Link, locale, loginUrl, navigate, num, t, useAct, useApp, useData, useLang, type GameCard } from './lib';
import { ask } from './ask';
import { Badge, Button, Card, EmptyState, Field, Icon, Input, Label, Modal, Notice, Segmented, Select, Switch, Textarea, keyStyle, setDocumentKeyColor, wordFit } from './ui';
import { siteUrl } from './site';
import { JamBadgePills, JamBadgesList, localizedLabel, prizeKindLabel, rankRangeLabel, trackLabel, type FrozenSnapshotRow, type JamBadge, type JamPass, type JamPrize, type WarmUpState } from './jam-badges';
import { SectionHead } from './store';
import './follow.css';
import { SkGame } from './skeletons';
import { Sk, SkBtn, Skeleton, SkLines, SkT } from './ui/skeleton';

type Phase = 'upcoming' | 'entries' | 'voting' | 'auditing' | 'jury_review' | 'results' | 'running' | 'ended' | 'cancelled';
interface Jam {
  id: string; slug: string; kind: 'jam' | 'festival'; title: string; description: string | null; theme: string | null; theme_hidden: boolean;
  criteria: string[]; new_only: boolean; starts_at: number; ends_at: number; voting_ends_at: number | null; featured: boolean;
  host: { id: string; name: string }; phase: Phase; is_host: boolean; entries?: number;
  lang: string | null; region: string[];   // the language it is written in; [] = global, else the interface languages it is listed for
  // in the reader's language (src/jam-i18n.js): criteria stay the keys votes are filed under, criteria_labels are shown
  criteria_labels?: string[]; shown?: { lang: string | null; source: 'ai' | 'host' | 'original' };
  original?: { title: string; theme: string | null; description: string | null; criteria_labels: string[] };
  // official event & judging extensions (migrations/0149_jam_prizes.sql)
  allow_free_entry?: boolean;
  judging_mode?: 'community' | 'hybrid' | 'jury' | 'telemetry';
  audit_hours?: number;
  min_play_seconds?: number;
  official_rules_url?: string | null;
  results_status?: 'open' | 'auditing' | 'jury_review' | 'frozen';
  results_frozen_at?: number | null;
}
interface Entry {
  game: GameCard; entrant: string; voters: number; mine: boolean;
  my_scores?: Record<string, number> | null; played?: boolean;
  scores?: Record<string, number>; overall?: number | null; rank?: number | null;
  frozen_version?: number | null; community_bayes?: number | null; jury_score?: number | null;
  final_score?: number | null; track_ranks?: Record<string, number>; badges?: JamBadge[];
}

const phaseLabel = (j: Jam) => ({
  upcoming: t('Starts {date}', '{date} 开始', { date: date(j.starts_at) }),
  entries: t('Entries open until {date}', '投稿截止 {date}', { date: date(j.ends_at) }),
  voting: t('Voting until {date}', '投票截止 {date}', { date: date(j.voting_ends_at || j.ends_at) }),
  auditing: t('Verifying votes and entries', '结果核验中'),
  jury_review: t('Jury review in progress', '评审团终审中'),
  results: t('Final results', '最终结果已公布'),
  running: t('On now, until {date}', '进行中，至 {date}', { date: date(j.ends_at) }),
  ended: t('Ended', '已结束'),
  cancelled: t('Cancelled', '已取消'),
}[j.phase] || j.phase);

/** A language's name in the reader's own language (Chinese, 中文, 中国語), for a language region's label. */
const langName = (code: string) => { try { return new Intl.DisplayNames([locale()], { type: 'language' }).of(code === 'zh-TW' ? 'zh' : code) || code; } catch { return code; } };
/** The language an event was written in, telling 简体 from 繁體 (an event can be translated between them). */
const writtenIn = (code: string | null) => (!code || code === 'other' ? t('another language', '其他语言') : (() => { try { return new Intl.DisplayNames([locale()], { type: 'language' }).of(code === 'zh' ? 'zh-Hans' : code === 'zh-TW' ? 'zh-Hant' : code) || code; } catch { return code; } })());
const regionLabel = (region: string[]) => t('{lang} region', '{lang}区', { lang: langName(region[0]) });
/** The events lists for the reader's interface language: a language region's events are listed only inside it. */
const jamsPath = (lang: string) => `/jams?lang=${encodeURIComponent(lang)}`;

function countdownParts(targetMs: number) {
  const diff = Math.max(0, targetMs - Date.now());
  const days = Math.floor(diff / 86400000);
  const hours = Math.floor((diff % 86400000) / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { days: pad(days), hours: pad(hours), mins: pad(mins), active: diff > 0 };
}

function Countdown({ target }: { target: number }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 60000);
    return () => clearInterval(id);
  }, []);
  const c = countdownParts(target);
  if (!c.active) return null;
  return (
    <div className="pl-count">
      <div><b>{c.days}</b><span>{t('Days', '天')}</span></div>
      <div><b>{c.hours}</b><span>{t('Hours', '小时')}</span></div>
      <div><b>{c.mins}</b><span>{t('Min', '分钟')}</span></div>
    </div>
  );
}

function JamPosterCard({ j }: { j: Jam }) {
  const ks = keyStyle(j.slug);
  return (
    <Link to={`/jams/${j.slug}`} className="pl-poster" style={{ ...ks, minHeight: 280 }}>
      <span className="row">
        <span className="pill">{phaseLabel(j)}</span>
        {j.featured && <span className="pill">{t('HearthCade event', 'HearthCade 官方活动')}</span>}
        {j.featured && j.allow_free_entry && <span className="pill">{t('Free entry pass', '免费参赛通行证')}</span>}
        {!!j.region?.length && <span className="pill">{regionLabel(j.region)}</span>}
      </span>
      <div className="hc-col" style={{ gap: 10 }}>
        <span className="row" style={{ alignItems: 'flex-end' }}>
          <h3 style={{ fontSize: 'clamp(28px, 3vw, 42px)' }}>{j.title}</h3>
          <span className="round" aria-hidden="true"><Icon kind="arrow" /></span>
        </span>
        <span style={{ fontSize: 14, fontWeight: 600, color: '#fff' }}>
          {j.theme ? `${t('Theme: {theme}', '主题：{theme}', { theme: j.theme })} · ` : ''}
          {t('Hosted by {name}', '主办：{name}', { name: j.host.name })} · {j.entries === 1 ? t('1 entry', '1 个参赛作品') : t('{n} entries', '{n} 个参赛作品', { n: num(j.entries || 0) })}
        </span>
      </div>
    </Link>
  );
}

const toLocal = (ms: number) => { const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
const fromLocal = (s: string) => new Date(s).getTime();

function HostForm({ onDone, onCancel }: { onDone: (slug: string) => void; onCancel?: () => void }) {
  const { user } = useApp(), { busy, act } = useAct(), day = 86400000, start = Math.ceil(Date.now() / 3600000) * 3600000 + day;
  const isAdmin = user?.role === 'admin';
  const [f, setF] = useState({
    lang: getLang() as string,
    region: 'global' as 'global' | 'local',
    kind: 'jam' as 'jam' | 'festival',
    title: '',
    theme: '',
    description: '',
    criteria: [t('Fun', '趣味性'), t('Originality', '原创性'), t('Presentation', '表现力'), t('Theme', '主题')].join('\n'),
    starts: toLocal(start),
    ends: toLocal(start + 2 * day),
    voting: toLocal(start + 9 * day),
    new_only: true,
    non_monetary_pledge: false,
    allow_free_entry: isAdmin,
    judging_mode: 'community' as 'community' | 'hybrid' | 'jury' | 'telemetry',
    audit_hours: isAdmin ? '48' : '0',
    min_play_seconds: isAdmin ? '120' : '30',
    official_rules_url: '',
  });
  const criteria = f.criteria.split('\n').map((line) => line.trim()).filter(Boolean);
  const invalidCriteria = f.kind === 'jam' && (criteria.length > JAM_LIMITS.criteria || criteria.some((line) => line.length > JAM_LIMITS.criterion));
  const pledgeOk = isAdmin || f.non_monetary_pledge;
  const go = () => act('host', async () => {
    const body: Record<string, unknown> = {
      lang: f.lang,
      region: f.lang === 'other' ? 'global' : f.region,
      kind: f.kind,
      title: f.title,
      theme: f.theme,
      description: f.description,
      criteria,
      starts_at: fromLocal(f.starts),
      ends_at: fromLocal(f.ends),
      voting_ends_at: f.kind === 'jam' ? fromLocal(f.voting) : undefined,
      new_only: f.new_only,
      non_monetary_pledge: isAdmin ? true : f.non_monetary_pledge,
    };
    if (isAdmin) {
      body.featured = true;
      body.allow_free_entry = f.allow_free_entry;
      body.judging_mode = f.judging_mode;
      body.audit_hours = Math.max(0, Math.round(Number(f.audit_hours) || 0));
      body.min_play_seconds = Math.max(0, Math.round(Number(f.min_play_seconds) || 0));
      if (f.official_rules_url.trim()) body.official_rules_url = f.official_rules_url.trim();
    }
    const r = await api<{ slug: string }>('/jams', { body });
    onDone(r.slug);
  }, t('Your event is up.', '活动已发布。'));

  return (
    <section className="hc-surface hc-pad hc-col" style={{ gap: 18 }}>
      <div className="hc-row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{t('Host an event', '主办活动')}</h2>
        {onCancel && <Button variant="ghost" size="sm" onClick={onCancel}>{t('Cancel', '取消')}</Button>}
      </div>
      <Segmented value={f.kind} onChange={(k) => setF({ ...f, kind: k })} options={[['jam', t('Jam', '游戏创作节')], ['festival', t('Festival', '游戏节')]]} />
      <p className="hc-mute">{f.kind === 'jam' ? t('A jam has a theme, kept secret until it starts. Creators make a game for it, then players who played the entries score them on your criteria.', '游戏创作节有一个主题，开始前保密。创作者为它制作游戏，然后玩过参赛作品的玩家按你的评分项打分。') : t('A festival shows live and coming soon games together for a few days, with no voting.', '游戏节会在几天内集中展示已上线和即将推出的游戏，不设投票。')}</p>
      <div className="pl-2col">
        <Field label={t('Title', '标题')} help={t('The name of the event, shown on the events page and on every entry.', '活动名称，会显示在活动页面和每个参赛作品上。')}><Input value={f.title} maxLength={80} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder={t('Title', '标题')} /></Field>
        {f.kind === 'jam' && <Field label={t('Theme', '主题')} help={t('The idea every entry is built around, such as Only one button. It stays hidden until the jam starts, so nobody gets a head start.', '所有参赛作品围绕的创意，例如“只有一个按钮”。活动开始前保密，这样谁都不会提前准备。')}><Input value={f.theme} maxLength={80} onChange={(e) => setF({ ...f, theme: e.target.value })} placeholder={t('Theme (hidden until it starts)', '主题（开始前隐藏）')} /></Field>}
      </div>
      <Field
        label={t('Description', '说明')}
        help={t('Shown on the event page from the moment it is published: the rules, community recognition, and anything else entrants should know. Creator-hosted events must be free to enter and cannot offer or promise cash, gift cards, paid game keys, cryptocurrency, or anything of real monetary value.', '活动发布后即显示在活动页面上：规则、社区荣誉设置以及参与者须知。创作者主办活动须免费参与，且不得提供或承诺现金、礼品卡、付费游戏兑换码、加密货币或其他具有实际货币价值的奖品。')}
      >
        <Textarea rows={3} maxLength={2000} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder={t('Rules, community recognition, and anything entrants should know', '规则、社区荣誉设置以及参与者须知')} />
      </Field>
      <div className="pl-2col">
        <Field label={t('Written in', '原文语言')} help={t('The language you write the event in.', '你撰写活动内容所用的语言。')}>
          <Select value={f.lang} onChange={(e) => setF({ ...f, lang: e.target.value })} aria-label={t('Written in', '原文语言')}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
            <option value="other">{t('Another language', '其他语言')}</option>
          </Select>
        </Field>
        <Field label={t('Who can find it', '谁能看到')} help={f.region === 'local' && f.lang !== 'other'
          ? t('Listed only for people who use HearthCade in {lang}. Anyone with the link can still open it.', '只向使用{lang}界面的人列出。拿到链接的人仍然可以打开。', { lang: langName(f.lang) })
          : t('Listed for everyone, and translated automatically into the other languages.', '向所有人列出，并自动翻译成其他语言。')}>
          <Segmented value={f.lang === 'other' ? 'global' : f.region} onChange={(r) => setF({ ...f, region: r })} label={t('Who can find it', '谁能看到')}
            options={f.lang === 'other' ? [['global', t('Global', '全球')]] : [['global', t('Global', '全球')], ['local', t('Only the {lang} region', '仅{lang}区', { lang: langName(f.lang) })]]} />
        </Field>
      </div>
      <div className="hc-row wrap" style={{ gap: 16 }}>
        <Field label={<Label help={f.kind === 'jam' ? t('When the theme is revealed and creators can start entering games. In your local time.', '公布主题、创作者可以开始投稿的时间。按你的当地时间。') : t('When the festival opens to players. In your local time.', '游戏节向玩家开放的时间。按你的当地时间。')}>{t('Starts', '开始')}</Label>}><Input type="datetime-local" value={f.starts} onChange={(e) => setF({ ...f, starts: e.target.value })} /></Field>
        <Field label={<Label help={f.kind === 'jam' ? t('The last moment a creator can enter a game. Voting starts right after.', '创作者投稿的截止时间。投票随即开始。') : t('When the festival closes. Games stay on the platform afterwards.', '游戏节结束的时间。结束后游戏仍会留在平台上。')}>{f.kind === 'jam' ? t('Entries close', '投稿截止') : t('Ends', '结束')}</Label>}><Input type="datetime-local" value={f.ends} onChange={(e) => setF({ ...f, ends: e.target.value })} /></Field>
        {f.kind === 'jam' && <Field label={<Label help={t('When scoring ends and the results are published. Only players who played an entry can score it.', '评分结束并公布结果的时间。只有玩过参赛作品的玩家才能为其打分。')}>{t('Voting closes', '投票截止')}</Label>}><Input type="datetime-local" value={f.voting} onChange={(e) => setF({ ...f, voting: e.target.value })} /></Field>}
      </div>
      {f.kind === 'jam' && (
        <>
          <Field hint={t('Up to {count} lines, {max} characters per line.', '最多 {count} 行，每行最多 {max} 个字符。', { count: JAM_LIMITS.criteria, max: JAM_LIMITS.criterion })} label={<Label help={t('What players score each entry on, such as Fun or Use of theme. Each criterion is scored 1 to 5 and the averages decide the ranking.', '玩家为每个参赛作品打分的维度，例如“趣味性”或“主题契合度”。每项打 1 到 5 分，平均分决定排名。')}>{t('Criteria, one per line (up to 5)', '评分项，每行一个（最多 5 个）')}</Label>}><Textarea rows={4} maxLength={JAM_LIMITS.criteria * (JAM_LIMITS.criterion + 1) - 1} aria-invalid={invalidCriteria} value={f.criteria} onChange={(e) => setF({ ...f, criteria: e.target.value })} /></Field>
          <label className="hc-row hc-small" style={{ gap: 10 }}>
            <Switch checked={f.new_only} onChange={(e) => setF({ ...f, new_only: e.target.checked })} />
            <Label help={t('When on, only games created after the jam starts can be entered, so older games cannot join.', '开启后，只有活动开始后创建的游戏才能投稿，已有的旧游戏不能参加。')}>{t('Only games made for the jam', '只接受为本次活动制作的游戏')}</Label>
          </label>
        </>
      )}
      {isAdmin ? (
        <div className="surface-sub hc-col" style={{ gap: 12, padding: 16, borderRadius: 'var(--r-ctrl, 12px)' }}>
          <b>{t('Official event settings', '官方活动设置')}</b>
          <div className="pl-2col">
            <Field label={t('Judging mode', '评选模式')}>
              <Select value={f.judging_mode} onChange={(e) => setF({ ...f, judging_mode: e.target.value as any })}>
                <option value="community">{t('Community', '社区评选')}</option>
                <option value="hybrid">{t('Hybrid (community + jury)', '混合评选（社区+评审团）')}</option>
                <option value="jury">{t('Official jury', '官方评审团')}</option>
                <option value="telemetry">{t('Play activity', '试玩活跃度')}</option>
              </Select>
            </Field>
            <Field label={t('Official rules link (optional)', '官方规则链接（选填）')}>
              <Input value={f.official_rules_url} maxLength={500} onChange={(e) => setF({ ...f, official_rules_url: e.target.value })} placeholder="/legal/terms" />
            </Field>
            <Field label={t('Audit window (hours)', '核验冷却期（小时）')}>
              <Input type="number" min={0} max={336} value={f.audit_hours} onChange={(e) => setF({ ...f, audit_hours: e.target.value })} />
            </Field>
            <Field label={t('Minimum play time to vote (seconds)', '投票所需最低游玩时长（秒）')}>
              <Input type="number" min={0} max={3600} value={f.min_play_seconds} onChange={(e) => setF({ ...f, min_play_seconds: e.target.value })} />
            </Field>
          </div>
          <label className="hc-row hc-small" style={{ gap: 10 }}>
            <Switch checked={f.allow_free_entry} onChange={(e) => setF({ ...f, allow_free_entry: e.target.checked })} />
            <span>{t('Allow unlicensed creators to claim a free entry pass', '允许未持证创作者申领免费参赛通行证')}</span>
          </label>
        </div>
      ) : (
        <div className="surface-sub hc-col" style={{ gap: 8, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
          <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
            <Switch checked={f.non_monetary_pledge} onChange={(e) => setF({ ...f, non_monetary_pledge: e.target.checked })} />
            <span>{t('I confirm this community event is free to enter and offers no cash, gift cards, paid game keys, physical goods, or anything of real monetary value on or off the platform.', '我确认本社区活动免费参加，不提供也不在站内外承诺任何现金、礼品卡、付费游戏兑换码、实物或具有实际货币价值的奖品。')}</span>
          </label>
        </div>
      )}
      <div><Button variant="ink" onClick={() => void go()} disabled={busy === 'host' || invalidCriteria || !pledgeOk || !f.title.trim() || (f.kind === 'jam' && !f.theme.trim())}>{t('Publish event', '发布活动')}</Button></div>
    </section>
  );
}

/** /jams: featured jam banner, active/upcoming posters, past events, and host form for licensed creators. */
export function JamsPage() {
  const { user } = useApp(), lang = useLang();
  const { data, error, reload } = useData<{ current: Jam[]; past: Jam[] }>(jamsPath(lang));
  const [host, setHost] = useState(false);
  useEffect(() => { document.title = t('Jams and festivals', '游戏创作节与游戏节'); }, []);
  if (error && !data) return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  const canHost = !!user && (user.creator || user.role === 'admin');
  if (!data) return <JamsSkeleton canHost={canHost} />;
  const lead = data.current.find((j) => j.featured) || data.current[0] || null;
  const restCurrent = data.current.filter((j) => j.id !== lead?.id);

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      {!lead && (
        <section className="pl-hero">
          <h1 className="hc-display">{t('Jams and festivals', '游戏创作节与游戏节')}</h1>
          <p>{t('Make a game on a theme in a few days, or find new games together for a festival.', '在几天内围绕主题制作游戏，或在游戏节一起发现新游戏。')}</p>
          {canHost && !host && <div className="hc-row"><Button variant="ink" onClick={() => setHost(true)}><Icon kind="plus" />{t('Host an event', '主办活动')}</Button></div>}
        </section>
      )}

      {lead && (
        <section className="pl-jam" style={keyStyle(lead.slug)}>
          <div className="copy">
            <span className="hc-row wrap">
              <Badge solid>{phaseLabel(lead)}</Badge>
              {lead.featured && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{t('HearthCade event', 'HearthCade 官方活动')}</Badge>}
              {lead.featured && lead.allow_free_entry && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{t('Free entry pass', '免费参赛通行证')}</Badge>}
              {!!lead.region?.length && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{regionLabel(lead.region)}</Badge>}
            </span>
            <h1 className="hc-display" title={lead.title} style={wordFit(lead.title)}>{lead.title}</h1>
            <p style={{ fontSize: 'var(--fs-lg)', maxWidth: '42ch' }}>
              {lead.theme ? `${t('Theme: {theme}', '主题：{theme}', { theme: lead.theme })} · ` : ''}
              {lead.description || t('Make a game on a theme in a few days, or find new games together for a festival.', '在几天内围绕主题制作游戏，或在游戏节一起发现新游戏。')}
            </p>
            <Countdown target={lead.phase === 'upcoming' ? lead.starts_at : lead.phase === 'voting' && lead.voting_ends_at ? lead.voting_ends_at : lead.ends_at} />
            <div className="hc-row wrap">
              <Button to={`/jams/${lead.slug}`} size="lg" variant="onkey">{t('Enter event', '进入游戏节')}</Button>
              {canHost && !host && <Button size="lg" variant="tint" onClick={() => setHost(true)}><Icon kind="plus" />{t('Host an event', '主办活动')}</Button>}
            </div>
          </div>
          <div className="pl-jam-media is-count" aria-hidden="true">
            <span className="hc-display" style={{ fontSize: 'clamp(72px, 12vw, 150px)', opacity: 0.2 }}>{lead.entries || 0}</span>
          </div>
        </section>
      )}

      {host && <HostForm onDone={(slug) => navigate(`/jams/${slug}`)} onCancel={() => setHost(false)} />}

      {restCurrent.length > 0 && (
        <section className="pl-sec">
          <SectionHead title={t('On now and coming up', '进行中与即将开始')} />
          <div className="pl-grid">{restCurrent.map((j) => <JamPosterCard key={j.id} j={j} />)}</div>
        </section>
      )}

      {!data.current.length && !data.past.length && (
        <section className="pl-sec">
          <SectionHead title={t('How HearthCade events work', 'HearthCade 活动如何进行')} />
          <div className="hc-grid" style={{ '--min': '260px' } as CSSProperties}>
            <Card title={t('Game jams', '游戏创作节')} pad>
              <p className="hc-mute">{t('Build a playable browser game around a shared theme in a few days. Every entry runs directly in the browser with no download, so players can try games and vote in one click.', '在几天内围绕共同主题制作可玩的网页游戏。所有参赛作品无需下载即可在浏览器中直接试玩，玩家一键即可体验与投票。')}</p>
            </Card>
            <Card title={t('Store festivals', '商店游戏节')} pad>
              <p className="hc-mute">{t('Curated showcases highlighting indie web games by genre, mood or engine. Discover new browser games on phone or desktop and follow creators as they ship.', '按类型、氛围或引擎精选独立网页游戏的主题展映。在手机或电脑上即点即玩新游戏，并关注创作者的新作动态。')}</p>
            </Card>
          </div>
          <p className="hc-mute" style={{ marginTop: 16 }}>
            {t('Upcoming events will appear here as soon as they open. In the meantime, explore live games in the store or start building your own.', '新活动一经开启就会显示在这里。在此之前，欢迎先去商店逛逛已上线的游戏，或者开始创作你自己的作品。')}
          </p>
          <div className="hc-row wrap" style={{ marginTop: 12 }}>
            <Button to="/browse" variant="ink">{t('Browse all games', '浏览全部游戏')}</Button>
            <Button href={siteUrl('creator', '/')} variant="ghost">{t('Open HearthCade Creator', '前往创作站')}</Button>
          </div>
        </section>
      )}

      {!data.current.length && !!data.past.length && (
        <EmptyState icon={<Icon kind="trophy" />} title={t('Nothing on right now', '目前没有活动')}>
          {t('Check back soon, or host one.', '稍后再来看看，或者自己主办一个。')}
        </EmptyState>
      )}

      {!!data.past.length && (
        <section className="pl-sec">
          <SectionHead title={t('Recently ended', '最近结束')} />
          <div className="pl-grid">{data.past.map((j) => <JamPosterCard key={j.id} j={j} />)}</div>
        </section>
      )}
    </div>
  );
}

const critName = (c: string) => ({ Fun: t('Fun', '趣味性'), Originality: t('Originality', '原创性'), Presentation: t('Presentation', '表现力'), Theme: t('Theme', '主题') } as Record<string, string>)[c] ?? c;

function VoteBox({ slug, e, criteria, label: critLabel, onDone }: { slug: string; e: Entry; criteria: string[]; label: (c: string) => string; onDone: () => void }) {
  const { toast } = useApp(), { busy, act } = useAct(), [s, setS] = useState<Record<string, number>>(e.my_scores || {});
  const done = criteria.every((c) => s[c]);
  const send = () => act('vote:' + e.game.id, async () => {
    const r = await api<{ ok: boolean; badges_awarded?: string[] }>(`/jams/${slug}/votes/${e.game.id}`, { method: 'PUT', body: { scores: s } });
    if (r.badges_awarded?.length) toast(t('Vote saved! You unlocked a new player badge.', '投票已保存！你解锁了一枚新的玩家徽章。'));
    onDone();
  }, t('Vote saved.', '投票已保存。'));
  return (
    <div className="hc-surface hc-col pl-votebox" style={{ gap: 10, padding: 16 }}>
      {criteria.map((c) => (
        <div key={c} className="hc-row pl-vote-row" style={{ justifyContent: 'space-between' }}>
          <span className="hc-small" style={{ fontWeight: 650 }}>{critLabel(c)}</span>
          <span className="pl-star-pick" role="radiogroup" aria-label={critLabel(c)}>
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} type="button" role="radio" aria-checked={s[c] === n} className={(s[c] || 0) >= n ? 'on' : ''} onClick={() => setS({ ...s, [c]: n })} aria-label={t('{n} of 5', '{n}/5', { n })} style={{ width: 28, height: 28 }}>
                <Icon kind="star" />
              </button>
            ))}
          </span>
        </div>
      ))}
      <div><Button size="sm" variant="ink" onClick={() => void send()} disabled={!done || busy === 'vote:' + e.game.id}>{e.my_scores ? t('Update vote', '更新投票') : t('Vote', '投票')}</Button></div>
    </div>
  );
}

interface I18nRow { lang: string; status: 'pending' | 'ready' | 'failed'; edited: string[]; title: string | null; theme: string | null; description: string | null; criteria: (string | null)[] }
interface I18nView { lang: string | null; source: { title: string; theme: string | null; description: string | null; criteria: string[] }; built_in: string[]; translations: I18nRow[] }
const nameOf = (code: string) => LANGS.find((l) => l.code === code)?.name || code;

/** The host's view of the translations (src/jam-i18n.js): check each language, rewrite any field, or translate again. */
function TranslationsPanel({ slug, onSaved }: { slug: string; onSaved: () => void }) {
  const { data, reload } = useData<I18nView>(`/jams/${encodeURIComponent(slug)}/i18n`);
  const { busy, act } = useAct();
  const [pick, setPick] = useState('');
  const [f, setF] = useState<{ title: string; theme: string; description: string; criteria: string[] } | null>(null);
  const rows = data?.translations || [];
  const cur = rows.find((r) => r.lang === pick) || rows[0];
  useEffect(() => {
    if (cur) setF({ title: cur.title || '', theme: cur.theme || '', description: cur.description || '', criteria: (data?.source.criteria || []).map((c, i) => cur.criteria[i] || '') });
  }, [cur?.lang, cur?.status, cur?.title, data]);
  // a language still being translated: look again shortly
  useEffect(() => { if (!rows.some((r) => r.status === 'pending')) return; const id = setTimeout(() => void reload(), 15000); return () => clearTimeout(id); }, [data]);
  if (!data || !rows.length || !cur || !f) return null;
  const src = data.source;
  const state = (r: I18nRow) => (r.status === 'pending' ? t('Translating', '翻译中') : r.status === 'failed' ? t('Could not translate', '未能翻译') : r.edited.length ? t('Edited by you', '已手动修改') : t('Auto-translated', '自动翻译'));
  const save = () => act('i18n-save', async () => {
    await api(`/jams/${encodeURIComponent(slug)}/i18n/${encodeURIComponent(cur.lang)}`, { method: 'PUT', body: { title: f.title, ...(src.theme ? { theme: f.theme } : {}), ...(src.description ? { description: f.description } : {}), ...(src.criteria.length ? { criteria: f.criteria } : {}) } });
    await reload(); onSaved();
  }, t('Translation saved.', '译文已保存。'));
  const again = () => act('i18n-again', async () => { await api(`/jams/${encodeURIComponent(slug)}/i18n/${encodeURIComponent(cur.lang)}/retranslate`, { method: 'POST' }); await reload(); }, t('Translating again. It takes up to a minute.', '正在重新翻译，最多需要一分钟。'));
  return (
    <section className="hc-surface hc-pad hc-col" style={{ gap: 16 }}>
      <div className="hc-col" style={{ gap: 4 }}>
        <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{t('Translations', '翻译')}</h2>
        <p className="hc-mute hc-small">{t('Only you see this. Visitors read the event in their own language. Check any language and correct it if you like: your words replace the automatic ones. Your original always counts.', '只有你能看到这里。访客会看到自己语言的活动内容。你可以检查任一语言，需要时直接修改，你写的会替换自动译文。始终以你的原文为准。')}</p>
      </div>
      <Segmented wrap value={cur.lang} onChange={setPick} label={t('Language', '语言')} options={rows.map((r) => [r.lang, nameOf(r.lang)])} />
      <div className="hc-row wrap" style={{ gap: 8 }}>
        <Badge tone={cur.status === 'failed' ? 'bad' : cur.status === 'pending' ? undefined : 'good'}>{state(cur)}</Badge>
        {cur.status === 'failed' && <span className="hc-small hc-mute">{t('Visitors in this language see your original. Translate again, or write the translation yourself.', '这种语言的访客会看到你的原文。可以重新翻译，或自己写译文。')}</span>}
      </div>
      <Field label={t('Title', '标题')} hint={src.title}><Input value={f.title} maxLength={120} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
      {src.theme && <Field label={t('Theme', '主题')} hint={src.theme}><Input value={f.theme} maxLength={120} onChange={(e) => setF({ ...f, theme: e.target.value })} /></Field>}
      {src.description && <Field label={t('Description', '说明')}><Textarea rows={5} maxLength={3000} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>}
      {src.criteria.some((c) => !data.built_in.includes(c)) && (
        <div className="pl-2col">
          {src.criteria.map((c, i) => data.built_in.includes(c) ? null : (
            <Field key={i} label={t('Criterion: {name}', '评分项：{name}', { name: c })}><Input value={f.criteria[i] || ''} maxLength={60} onChange={(e) => { const v = f.criteria.slice(); v[i] = e.target.value; setF({ ...f, criteria: v }); }} /></Field>
          ))}
        </div>
      )}
      <div className="hc-row wrap">
        <Button variant="ink" onClick={() => void save()} disabled={busy === 'i18n-save' || !f.title.trim()}>{t('Save translation', '保存译文')}</Button>
        <Button variant="ghost" onClick={() => void again()} disabled={busy === 'i18n-again' || cur.status === 'pending'}>{t('Translate again', '重新自动翻译')}</Button>
        {cur.edited.length > 0 && <span className="hc-small hc-mute">{t('Translating again replaces your edits in this language.', '重新翻译会替换你在这种语言里的修改。')}</span>}
      </div>
    </section>
  );
}

/** Official jam prize showcase using shared .surface-sub cards and Badge pills (zero accent bars, zero vendor names). */
function PrizeShowcase({ jam, prizes }: { jam: Jam; prizes: JamPrize[] }) {
  if (!prizes.length && !jam.official_rules_url) return null;
  const hasCash = prizes.some((p) => p.kind === 'cash');
  const rulesLink = jam.official_rules_url ? (
    jam.official_rules_url.startsWith('/')
      ? <Link className="hc-link hc-small" to={jam.official_rules_url}>{t('Read Official Rules', '阅读官方规则')} →</Link>
      : <a className="hc-link hc-small" href={jam.official_rules_url} target="_blank" rel="noopener noreferrer">{t('Read Official Rules', '阅读官方规则')} →</a>
  ) : null;

  return (
    <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
      <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 10 }}>
        <div className="hc-row wrap" style={{ gap: 8 }}>
          <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{t('Awards & prizes', '奖项与奖品')}</h2>
          {jam.featured && <Badge tone="accent" dot={false}>{t('Official event', '官方活动')}</Badge>}
        </div>
        {rulesLink}
      </div>
      {prizes.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))', gap: 12 }}>
          {prizes.map((p) => (
            <div key={p.id} className="surface-sub hc-col" style={{ gap: 8, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <div className="hc-row wrap" style={{ gap: 6 }}>
                <Badge tone={p.kind === 'cash' ? 'good' : 'accent'} dot={false}>{rankRangeLabel(p.rank_from, p.rank_to)}</Badge>
                <Badge dot={false}>{trackLabel(p.track)}</Badge>
                {p.recipient_role === 'player' && <Badge tone="info" dot={false}>{t('Players 13+', '玩家 13+')}</Badge>}
              </div>
              <b style={{ fontSize: 16 }}>{localizedLabel(p.label || p.slot_key, p.label_i18n)}</b>
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span className="hc-small hc-mute">{prizeKindLabel(p.kind)}</span>
                {p.kind === 'cash' && p.amount_cents > 0 && (
                  <b style={{ color: 'var(--good)', fontVariantNumeric: 'tabular-nums' }}>{usd(p.amount_cents)}</b>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {jam.featured && (
        <p className="hc-small hc-mute">
          {hasCash
            ? t('Entering and claiming awards is free, and you never need a creator license or a selling account for it. A judging panel with independent judges decides the cash prizes. Winners must be 18 or older. We ask each of them by email for their details and a tax form, then send the money ourselves; where we cannot send cash, an equivalent non-cash package is available.', '参赛与领奖完全免费，不需要创作者许可证，也不需要收款商户账户。现金奖金由包含独立评委的评审团裁定，获奖者须年满 18 周岁。我们会通过邮件向获奖者索取资料和税表，然后由平台直接汇出奖金；无法发放现金的地区可换领等值的平台权益包。')
            : t('Participation and awards are free. Official awards are granted automatically once final results are verified and frozen.', '参赛与领奖完全免费。最终结果经核验并冻结后，官方奖项会自动发放。')}
        </p>
      )}
    </section>
  );
}

/** PlayClock warm-up voting queue panel during voting phase. */
function WarmUpPanel({ jam, warmUp }: { jam: Jam; warmUp: WarmUpState }) {
  const minSec = jam.min_play_seconds ?? 30;
  return (
    <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
      <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
        <div className="hc-row wrap" style={{ gap: 8 }}>
          <h2 style={{ fontSize: 'var(--fs-xl)' }}>{t('Voting queue', '随机预热评分队列')}</h2>
          <Badge tone={warmUp.unlocked ? 'good' : 'info'} dot={false}>
            {warmUp.unlocked
              ? t('Full voting unlocked', '已解锁自由投票')
              : t('{done} of {total} rated', '已完成 {done}/{total}', { done: warmUp.completed, total: warmUp.required })}
          </Badge>
        </div>
        <span className="hc-small hc-mute">{t('Play at least {sec}s to score each game', '每款至少真实游玩 {sec} 秒后方可评分', { sec: minSec })}</span>
      </div>
      {!warmUp.unlocked && (
        <p className="hc-small hc-mute">
          {t('To keep voting fair for every game, play and score your assigned random warm-up games first. Once you finish them, you can vote on any entry.', '为确保每款作品获得公平曝光，请先试玩并为系统随机指派的预热作品评分。完成后即可自由浏览并为任意参赛作品打分。')}
        </p>
      )}
      {!warmUp.unlocked && warmUp.queue.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 240px), 1fr))', gap: 10 }}>
          {warmUp.queue.map((item) => (
            <div key={item.project_id} className="surface-sub hc-col" style={{ gap: 8, padding: 12, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <div className="hc-row" style={{ justifyContent: 'space-between', gap: 6 }}>
                <Link className="hc-link" to={`/g/${encodeURIComponent(item.slug)}`}><b>{item.title}</b></Link>
                {item.voted ? <Badge tone="good" dot={false}>{t('Rated', '已评分')}</Badge> : item.played ? <Badge tone="accent" dot={false}>{t('Ready to vote', '可评分')}</Badge> : <Badge dot={false}>{t('Play first', '待试玩')}</Badge>}
              </div>
              {item.author && <span className="hc-small hc-mute">{item.author}</span>}
              <div className="hc-row wrap" style={{ gap: 6 }}>
                <Button size="sm" variant="primary" to={`/g/${encodeURIComponent(item.slug)}?play=1`}>{t('Play now', '立即试玩')}</Button>
                <a className="hc-link hc-small" href={`#entry-${encodeURIComponent(item.project_id)}`}>{t('Jump to score', '去评分')}</a>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

const REPORT_REASONS = (): [string, string][] => [
  ['monetary_prize', t('Prohibited cash, gift card, or real-value prize', '违规承诺现金、礼品卡或实际价值奖品')],
  ['entry_fee', t('Paid entry fee or off-platform payment required', '违规收取报名费或引导站外付款')],
  ['scam', t('Scam or misleading promises', '欺诈或虚假承诺')],
  ['rigged', t('Rigged judging or vote manipulation', '内定结果或刷票操控')],
  ['spam', t('Spam or unrelated promotion', '垃圾广告或无关推广')],
  ['harassment', t('Harassment or abuse', '骚扰或辱骂')],
  ['hate', t('Hate speech or discrimination', '仇恨言论或歧视')],
  ['other', t('Other rule violation', '其他违规行为')],
];

function ReportJamDialog({ slug, title, onClose }: { slug: string; title: string; onClose: () => void }) {
  const { busy, act } = useAct();
  const [reason, setReason] = useState('monetary_prize');
  const [detail, setDetail] = useState('');
  const send = () => act('report-jam', async () => {
    const r = await api<{ ok: boolean; already?: boolean }>(`/jams/${encodeURIComponent(slug)}/report`, { body: { reason, detail } });
    onClose();
    return r;
  }, t('Report received. Our moderation team will review this event.', '已收到举报，审核团队将会核查该活动。'));
  return (
    <Modal
      onClose={onClose}
      title={t('Report event: {title}', '举报活动：{title}', { title })}
      footer={<>
        <Button variant="ghost" onClick={onClose}>{t('Cancel', '取消')}</Button>
        <Button variant="danger" disabled={busy === 'report-jam'} loading={busy === 'report-jam'} onClick={() => void send()}>{t('Submit report', '提交举报')}</Button>
      </>}
    >
      <div className="hc-col" style={{ gap: 14 }}>
        <p className="hc-small hc-mute">{t('Tell us what is wrong with this event. Community events must be free to enter and cannot promise cash, gift cards, paid game keys, or off-platform prizes.', '请说明该活动存在的问题。社区活动必须免费参与，且不得承诺现金、礼品卡、付费游戏兑换码或站外奖品。')}</p>
        <Field label={t('Reason', '举报原因')}>
          <Select value={reason} onChange={(e) => setReason(e.target.value)}>
            {REPORT_REASONS().map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Select>
        </Field>
        <Field label={t('Details (optional)', '补充说明（选填）')}>
          <Textarea rows={4} maxLength={1000} value={detail} onChange={(e) => setDetail(e.target.value)} placeholder={t('Describe what happened or quote the relevant text…', '描述具体情况或相关细节…')} />
        </Field>
      </div>
    </Modal>
  );
}

interface Pick { id: string; slug?: string; title: string; reason?: 'not_live' | 'too_old' | 'mature' | 'hidden' | 'owner_only' | 'paid_entry' | 'paid' }
interface JamData {
  jam: Jam;
  entries: Entry[];
  prizes?: JamPrize[];
  badges?: JamBadge[];
  frozen_snapshot?: FrozenSnapshotRow[] | null;
  warm_up?: WarmUpState | null;
  my_pass?: JamPass | null;
  is_judge?: boolean;
  eligible?: Pick[];
  blocked?: Pick[];
  my_entries?: number;
  owner_only?: boolean;
  free_entry_only?: boolean;
  limits: { min_votes: number; entries_per_creator: number };
}

const whyNot = (j: Jam, r: Pick['reason']) => ({
  not_live: j.kind === 'festival' ? t('Publish it, or put up its coming soon page, to enter it.', '发布它，或开启它的即将推出页面，即可参加。') : t('Publish it first: voters play the live version.', '请先发布：投票者玩的是线上版本。'),
  too_old: t('Made before the jam started. This jam takes only games made for it.', '在活动开始前创建。本活动只接受为它新做的游戏。'),
  mature: t('Adults-only games cannot be entered.', '成人向游戏不能参加。'),
  hidden: t('Hidden from the store, so it cannot be entered.', '已从商店隐藏，不能参加。'),
  owner_only: t('Only the project owner can enter this game into an official prize event.', '官方有奖活动只能由项目所有者亲自提交该游戏。'),
  paid_entry: t('Official jam entries must be free to play during submission and voting.', '官方创作节的参赛作品在投稿与投票期间必须设为免费。'),
  paid: t('Paid games cannot enter a game jam. Only free games can take part.', '付费游戏不能参加 Game Jam，仅免费游戏可参赛。'),
}[r || 'not_live']);

const passStatusLabel = (status: JamPass['status']): [string, 'good' | 'warn' | 'bad' | 'info' | undefined] => ({
  issued: [t('Active pass (ready to publish)', '通行证有效（可发布作品）'), 'good'],
  bound: [t('Bound to project', '已绑定项目'), 'info'],
  consumed: [t('Used for entry', '已用于参赛'), 'good'],
  revoked: [t('Revoked', '已撤销'), 'bad'],
  expired: [t('Expired', '已过期'), undefined],
} as Record<JamPass['status'], [string, 'good' | 'warn' | 'bad' | 'info' | undefined]>)[status];

function FreeEntryPassBox({ slug, pass, onClaimed }: { slug: string; pass: JamPass | null | undefined; onClaimed: () => Promise<unknown> | void }) {
  const { refresh } = useApp(), { busy, act } = useAct();
  const [age18, setAge18] = useState(false);
  const claim = () => act('claim-pass', async () => {
    await api(`/jams/${encodeURIComponent(slug)}/pass`, { body: { age_18_confirmed: true } });
    await Promise.all([refresh(), onClaimed()]);
  }, t('Free entry pass issued! You can now publish one free game for this official event.', '免费参赛通行证已发放！你现在可以为本次官方活动免费发布一款参赛作品。'));

  if (pass) {
    const [stLabel, stTone] = passStatusLabel(pass.status);
    return (
      <div className="surface-sub hc-col" style={{ gap: 8, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
        <div className="hc-row wrap" style={{ gap: 8 }}>
          <b>{t('Your free official event entry pass', '你的免费官方活动参赛通行证')}</b>
          <Badge tone={stTone} dot={false}>{stLabel}</Badge>
        </div>
        <p className="hc-small hc-mute">
          {pass.status === 'issued'
            ? t('Valid until {date}. Publish one free game from your console, then select it below to enter before entries close.', '有效期至 {date}。在控制台免费发布一款作品后，在投稿截止前回到此处选择提交参赛。', { date: dateTime(pass.expires_at) })
            : pass.status === 'bound'
              ? t('This pass is bound to your project. Enter it below before submissions close so it stays live.', '该通行证已绑定至你的项目，请在投稿截止前在下方完成提交。')
              : pass.status === 'consumed'
                ? t('Your pass is active for your official entry. Withdrawing without a creator license will take a pass-only game offline.', '你的通行证已用于本次官方参赛。若无创作者许可证且撤回参赛，仅凭通行证发布的作品将自动下线。')
                : t('This entry pass is no longer active.', '该参赛通行证已失效。')}
        </p>
      </div>
    );
  }

  return (
    <div className="surface-sub hc-col" style={{ gap: 10, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
      <div className="hc-row wrap" style={{ gap: 8 }}>
        <b>{t('No creator license? Claim a free entry pass', '没有创作者许可证？免费领取参赛通行证')}</b>
        <Badge tone="good" dot={false}>{t('No purchase necessary', '无需付费')}</Badge>
      </div>
      <p className="hc-small hc-mute">
        {t('Official HearthCade events are free to enter. Claim one free entry pass to publish a free game for this event without buying a creator license.', 'HearthCade 官方活动免费参与。申领一张免费参赛通行证，无需购买创作者许可证即可为本次活动发布一款免费参赛作品。')}
      </p>
      <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
        <Switch checked={age18} onChange={(e) => setAge18(e.target.checked)} />
        <span>{t('I confirm I am at least 18 years old and agree to follow the event rules.', '我确认已年满 18 周岁，并同意遵守活动规则。')}</span>
      </label>
      <div>
        <Button size="sm" variant="primary" disabled={!age18 || busy === 'claim-pass'} loading={busy === 'claim-pass'} onClick={() => void claim()}>
          {t('Claim free entry pass', '领取免费参赛通行证')}
        </Button>
      </div>
    </div>
  );
}

function EnterCard({ slug, data, open, reload }: { slug: string; data: JamData; open: boolean; reload: () => Promise<unknown> | void }) {
  const { user, config } = useApp(), { busy, act } = useAct();
  const [pick, setPick] = useState('');
  const j = data.jam;
  if (j.phase === 'cancelled' || j.phase === 'ended' || j.phase === 'results' || j.phase === 'voting' || j.phase === 'auditing' || j.phase === 'jury_review') return null;
  const title = j.kind === 'festival' ? t('Show your game in this festival', '让你的游戏参加本游戏节') : t('Take part in this jam', '参加本次游戏创作节');
  const canUsePass = !!j.featured && !!j.allow_free_entry;
  // while the platform asks for a license to create projects, the free entry pass is how a creator without one makes a
  // game for a jam that takes only new games, so it is offered for jams too (review 2026-12-20)
  const createNeedsLicense = !!config?.settings?.creator_fee_for_projects;
  const showPassBox = !!user && !user.creator && (!!data.my_pass || (canUsePass && (j.kind !== 'jam' || createNeedsLicense)));
  const passForSignIn = canUsePass && (j.kind !== 'jam' || createNeedsLicense);

  if (!open) return (
    <section className="hc-surface hc-pad hc-col" style={{ gap: 12 }}>
      <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{title}</h2>
      <p className="hc-mute">{t('Entries open {date}. The theme is revealed then: make a new game for it and enter it here.', '{date} 开放投稿，届时公布主题：为它做一款新游戏，然后在这里参加。', { date: date(j.starts_at) })}</p>
      {j.kind === 'jam' && (
        <p className="hc-small">{createNeedsLicense
          ? t('Game jam entries must be free games. Creating a new project needs a creator license right now; this jam\'s free entry pass lets you make one for it.', 'Game Jam 参赛作品必须是免费游戏。目前创建新项目需要创作者许可；本次活动的免费参赛通行证可以让你为它创建一个项目。')
          : t('Game jam entries must be free games — anyone can create and publish a free game without a creator license.', 'Game Jam 参赛作品必须是免费游戏——任何人都无需创作者许可即可创作并发布免费游戏。')}</p>
      )}
      {showPassBox && <FreeEntryPassBox slug={slug} pass={data.my_pass} onClaimed={reload} />}
      {user ? (
        <div className="hc-row wrap">
          <Button to="/console" variant="ink">{t('Open creator console', '打开创作者控制台')}</Button>
        </div>
      ) : passForSignIn ? (
        <div className="hc-row wrap"><Button to={loginUrl()} variant="ink">{t('Sign in to claim a free entry pass', '登录领取免费参赛通行证')}</Button></div>
      ) : null}
    </section>
  );
  if (!user) return (
    <section className="hc-surface hc-pad hc-col" style={{ gap: 12 }}>
      <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{title}</h2>
      <p className="hc-mute">{t('Sign in to enter one of your games, or to vote on the entries.', '登录后即可用你的游戏参加，或为参赛作品投票。')}</p>
      <div><Button to={loginUrl()} variant="ink">{t('Sign in', '登录')}</Button></div>
    </section>
  );
  const max = data.limits.entries_per_creator, mine = data.my_entries || 0, eligible = data.eligible || [], blocked = data.blocked || [];
  const enter = () => act('enter', async () => { await api(`/jams/${slug}/entries`, { body: { project: pick } }); setPick(''); await reload(); }, t('Your game is in.', '你的游戏已参加。'));
  return (
    <section className="hc-surface hc-pad hc-col" style={{ gap: 18 }}>
      <div>
        <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{title}</h2>
        <p className="hc-mute hc-small" style={{ marginTop: 4 }}>{mine ? t('You have {n} of {max} entries in.', '你已提交 {n} 个参赛作品（最多 {max} 个）。', { n: mine, max }) : t('Each creator can enter up to {max} games.', '每位创作者最多可提交 {max} 款游戏。', { max })}</p>
        {(data.free_entry_only || data.owner_only) && (
          <p className="hc-small hc-mute" style={{ marginTop: 4 }}>
            {data.free_entry_only
              ? (j.featured
                ? t('All entries in this official jam must be free to play during submission and voting.', '本次官方创作节的所有参赛作品在投稿与投票期间必须设为免费。')
                : t('Only free games can enter a game jam, and entries stay free until voting ends.', '仅免费游戏可参加游戏创作节，且参赛作品在投票结束前需保持免费。'))
              : ''}
            {data.free_entry_only && data.owner_only ? ' ' : ''}
            {data.owner_only ? t('Only the project owner may enter or withdraw a game; awards always belong to the project owner.', '仅项目所有者可提交或撤回参赛作品；所有奖项与奖金均归项目所有者所有。') : ''}
          </p>
        )}
      </div>
      {showPassBox && <FreeEntryPassBox slug={slug} pass={data.my_pass} onClaimed={reload} />}
      {mine >= max ? null : eligible.length ? (
        <div className="hc-row wrap">
          <select className="hc-select" style={{ flex: '1 1 240px' }} value={pick} onChange={(e) => setPick(e.target.value)} aria-label={t('Your game', '你的游戏')}><option value="">{t('Choose one of your games', '选择你的一款游戏')}</option>{eligible.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}</select>
          <Button variant="ink" onClick={() => void enter()} disabled={!pick || busy === 'enter'}>{t('Enter this game', '用这款游戏参加')}</Button>
        </div>
      ) : (
        <div className="pl-steps">
          <div>
            <b>{j.kind === 'jam' && j.new_only ? t('Make a new free game for the jam.', '为本次活动做一款新的免费游戏。') : j.kind === 'jam' ? t('Make a free game.', '做一款免费游戏。') : t('Make a game.', '做一款游戏。')}</b>
            <p>{t('Your agent builds it; it appears in Your games.', '由你的智能体制作，完成后会出现在「我的游戏」里。')} <Link className="hc-link" to="/console">{t('Open console', '打开控制台')}</Link></p>
          </div>
          <div>
            <b>{j.kind === 'festival' ? t('Publish it, or put up its coming soon page.', '发布它，或开启它的即将推出页面。') : t('Publish it for free (no creator license needed).', '免费发布（无需创作者许可）。')}</b>
            <p>{t('Then come back here: it shows in the picker.', '然后回到这里，它就会出现在选择列表中。')}</p>
          </div>
        </div>
      )}
      {mine < max && !!blocked.length && (
        <div className="hc-col" style={{ gap: 6 }}>
          <span className="hc-small">{t('Your games that cannot enter yet', '你暂时不能参加的游戏')}</span>
          <div className="pl-facts">
            {blocked.slice(0, 6).map((g) => (
              <div key={g.id}><Link className="hc-link" to={`/console/p/${g.id}`}>{g.title}</Link><span className="hc-small">{whyNot(j, g.reason)}</span></div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

/** /jams/<slug>: one event. */
export function JamPage({ slug }: { slug: string }) {
  const { user } = useApp(), { busy, act } = useAct(), lang = useLang(), [orig, setOrig] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const { data, error, reload } = useData<JamData>(`/jams/${encodeURIComponent(slug)}?lang=${encodeURIComponent(lang)}`);
  useEffect(() => {
    if (data) {
      document.title = data.jam.title;
      setDocumentKeyColor(data.jam.slug);
    }
  }, [data]);
  if (error && !data) return <div className="pl-hero">{error.status === 404 ? <EmptyState title={t('No such event', '找不到该活动')} action={<Button to="/jams">{t('All jams and festivals', '全部活动')}</Button>} /> : <Fail error={error} retry={reload} />}</div>;
  if (!data) return <JamSkeleton />;
  // "Show original" puts the host's own words in place of the translation, everywhere on the page
  const j: Jam = orig && data.jam.original ? { ...data.jam, ...data.jam.original } : data.jam;
  const label = (c: string) => { const l = j.criteria_labels?.[j.criteria.indexOf(c)]; return l && l !== c ? l : critName(c); };
  const translated = !!data.jam.original && data.jam.shown?.source !== 'original';
  const pending = !translated && !j.region?.length && !!j.lang && j.lang !== lang;
  const open = j.kind === 'festival' ? j.phase === 'upcoming' || j.phase === 'running' : j.phase === 'entries';
  const resultsLocked = j.phase === 'auditing' || j.phase === 'jury_review' || j.results_status === 'auditing' || j.results_status === 'jury_review';
  const resultsFrozen = j.phase === 'results' && !resultsLocked;
  const ks = keyStyle(j.slug);
  const leadCover = data.entries.find((e) => e.game.cover)?.game.cover;
  const leave = (pid: string) => act('leave', async () => { await api(`/jams/${slug}/entries/${pid}`, { method: 'DELETE' }); await reload(); }, t('Entry withdrawn.', '已撤回参赛。'));
  const cancel = async () => {
    const ok = await ask({
      title: t('Cancel "{title}"?', '取消活动“{title}”吗？', { title: j.title }),
      body: t('This cannot be undone. Entries and voting stop, and the event cannot be restored.', '此操作无法撤销。参赛作品和投票都将停止，且活动无法恢复。'),
      confirm: t('Cancel event', '取消活动'),
      danger: true,
      typed: j.title,
      typedLabel: t('Type the event name ({title}) to confirm', '输入活动名称（{title}）以确认', { title: j.title }),
    });
    if (!ok) return;
    void act('cancel', async () => { await api(`/jams/${slug}`, { method: 'DELETE' }); await reload(); }, t('The event is cancelled.', '活动已取消。'));
  };
  const snapById = new Map((data.frozen_snapshot || []).map((r) => [r.project_id, r]));
  const badgesByProject = new Map<string, JamBadge[]>();
  const playerAwards: JamBadge[] = [];
  for (const b of data.badges || []) {
    if (b.recipient_role === 'player' || !b.project_id) playerAwards.push(b);
    else {
      const list = badgesByProject.get(b.project_id) || [];
      list.push(b);
      badgesByProject.set(b.project_id, list);
    }
  }
  const minPlaySec = j.min_play_seconds ?? 30;
  const outside = !!j.region?.length && !j.region.includes(lang);

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      {outside && <Notice tone="info">{t('This event is for the {lang} region, so it is shown in {lang}.', '这个活动面向{lang}区，内容以{lang}显示。', { lang: langName(j.region[0]) })}</Notice>}
      <section className="pl-jam" style={ks}>
        <div className="copy">
          <span className="hc-row wrap">
            <Badge solid>{phaseLabel(j)}</Badge>
            <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{data.entries.length === 1 ? t('1 entry', '1 个参赛作品') : t('{n} entries', '{n} 个参赛作品', { n: num(data.entries.length) })}</Badge>
            {j.featured && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{t('HearthCade event', 'HearthCade 官方活动')}</Badge>}
            {j.featured && j.allow_free_entry && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{t('Free entry pass', '免费参赛通行证')}</Badge>}
            {!!j.region?.length && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{regionLabel(j.region)}</Badge>}
          </span>
          <h1 className="hc-display" title={j.title} style={wordFit(j.title)}>{j.title}</h1>
          <p style={{ fontSize: 'var(--fs-lg)', maxWidth: '42ch' }}>
            {t('Hosted by {name}', '主办：{name}', { name: j.host.name })}
            {j.kind === 'jam' ? ` · ${t('Theme', '主题')}: ${j.theme ?? t('Revealed when the jam starts', '活动开始时公布')}` : ''}
          </p>
          {(j.phase === 'upcoming' || j.phase === 'entries' || j.phase === 'voting' || j.phase === 'running') && (
            <Countdown target={j.phase === 'upcoming' ? j.starts_at : j.phase === 'voting' && j.voting_ends_at ? j.voting_ends_at : j.ends_at} />
          )}
          <div className="hc-row wrap" style={{ gap: 8 }}>
            {data.is_judge && j.phase !== 'cancelled' && (
              <Button size="sm" variant="onkey" to={`/jams/${encodeURIComponent(j.slug)}/judge`}>{t('Judge scoring', '评委评分')}</Button>
            )}
            {j.is_host && j.phase !== 'results' && j.phase !== 'ended' && j.phase !== 'cancelled' && (
              <Button size="sm" variant="tint" onClick={() => void cancel()} disabled={busy === 'cancel'}>{t('Cancel event', '取消活动')}</Button>
            )}
            {user && !j.is_host && j.phase !== 'cancelled' && (
              <Button size="sm" variant="tint" onClick={() => setReportOpen(true)} icon={<Icon kind="flag" />}>{t('Report event', '举报活动')}</Button>
            )}
          </div>
        </div>
        <div className="pl-jam-media" aria-hidden="true">
          {leadCover ? <img src={leadCover} alt="" loading="lazy" /> : <span className="hc-display" style={{ fontSize: 'clamp(72px, 12vw, 150px)', opacity: 0.2 }}>{j.title.slice(0, 1).toUpperCase()}</span>}
        </div>
      </section>

      {resultsLocked && (
        <Notice
          tone="info"
          title={j.phase === 'jury_review' || j.results_status === 'jury_review'
            ? t('Results locked: jury review in progress', '结果已锁定：官方评审团正在终审')
            : t('Results locked: verifying votes and entries', '结果已锁定：正在核验投票与参赛作品')}
        >
          {t('Voting has closed. Rankings and scores remain hidden while votes, originality checks, and judging are finalized. Verified final results will be published here once frozen.', '投票已结束。在反作弊核验、原创性复检与评审完成前，所有分数与排名均保持锁定隐藏。最终结果冻结后将在此处正式公布。')}
        </Notice>
      )}

      {resultsFrozen && j.results_frozen_at && (
        <Notice tone="good" title={t('Verified final results', '最终结果已核验并冻结')}>
          {t('Final standings were verified and frozen on {date}.', '最终榜单已于 {date} 完成核验并冻结。', { date: dateTime(j.results_frozen_at) })}
        </Notice>
      )}

      {(data.prizes?.length || j.official_rules_url) ? <PrizeShowcase jam={j} prizes={data.prizes || []} /> : null}

      <EnterCard slug={slug} data={data} open={open} reload={reload} />

      {j.phase === 'voting' && data.warm_up && <WarmUpPanel jam={j} warmUp={data.warm_up} />}

      <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
        {translated && (
          <div className="hc-row wrap" style={{ gap: 8 }}>
            <Badge>{data.jam.shown?.source === 'host' ? t('Translated by the host', '主办方提供的翻译') : t('Auto-translated', '自动翻译')}</Badge>
            <span className="hc-small hc-mute">{t('Written in {lang}. The original is what counts.', '原文为{lang}，以原文为准。', { lang: writtenIn(j.lang) })}</span>
            <Button size="sm" variant="ghost" onClick={() => setOrig(!orig)}>{orig ? t('Show translation', '查看译文') : t('Show original', '查看原文')}</Button>
          </div>
        )}
        {pending && (
          <div className="hc-row wrap" style={{ gap: 8 }}>
            <Badge>{t('Original ({lang})', '原文（{lang}）', { lang: writtenIn(j.lang) })}</Badge>
            <span className="hc-small hc-mute">{t('The translation will be ready soon.', '翻译稍后就绪。')}</span>
          </div>
        )}
        {j.description && <p style={{ fontSize: 'var(--fs-lg)', color: 'var(--text-2)' }}>{j.description}</p>}
        <dl className="pl-facts">
          <div><dt>{t('Starts', '开始')}</dt><dd>{date(j.starts_at)}</dd></div>
          <div><dt>{j.kind === 'jam' ? t('Entries close', '投稿截止') : t('Ends', '结束')}</dt><dd>{date(j.ends_at)}</dd></div>
          {j.voting_ends_at && <div><dt>{t('Voting closes', '投票截止')}</dt><dd>{date(j.voting_ends_at)}</dd></div>}
          {j.kind === 'jam' && <div><dt>{t('Theme', '主题')}</dt><dd>{j.theme ?? t('Revealed when the jam starts', '活动开始时公布')}</dd></div>}
          {j.kind === 'jam' && <div><dt>{t('Scored on', '评分项')}</dt><dd>{j.criteria.map(label).join(getLang() === 'zh' || getLang() === 'zh-TW' || getLang() === 'ja' ? '、' : ', ')}</dd></div>}
        </dl>
        {j.kind === 'jam' && (
          <p className="hc-small">
            {j.new_only ? `${t('Only games created after the jam starts can enter.', '只有活动开始后创建的游戏才能参加。')} ` : ''}
            {t('Only free games can enter a game jam, and entries stay free until voting ends.', '仅免费游戏可参加游戏创作节，且参赛作品在投票结束前需保持免费。')}{' '}
            {minPlaySec > 30
              ? t('Players must play a game for at least {sec} seconds to vote on it. An entry needs {n} voters to be ranked.', '玩家至少需游玩 {sec} 秒才能为该作品投票。参赛作品需要 {n} 位有效投票者才会进入排名。', { sec: minPlaySec, n: data.limits.min_votes })
              : t('Only players who played a game can vote on it. An entry needs {n} voters to be ranked.', '只有玩过游戏的玩家才能为它投票。参赛作品需要 {n} 位投票者才会进入排名。', { n: data.limits.min_votes })}
          </p>
        )}
      </section>

      {(data.jam.is_host || user?.role === 'admin') && j.phase !== 'cancelled' && <TranslationsPanel slug={slug} onSaved={() => void reload()} />}

      <section className="pl-sec">
        <SectionHead title={resultsFrozen ? t('Results', '结果') : t('Entries', '参赛作品')} note={data.entries.length === 1 ? t('1 entry', '1 个参赛作品') : t('{n} entries', '{n} 个参赛作品', { n: num(data.entries.length) })} />
        {!data.entries.length ? <p className="hc-mute">{t('No entries yet.', '还没有参赛作品。')}</p> : (
          <div className={j.phase === 'voting' ? 'pl-grid pl-jam-entries is-voting' : 'pl-grid pl-jam-entries'}>
            {data.entries.map((e) => {
              const snap = resultsFrozen ? snapById.get(e.game.id) : undefined;
              const entryRank = resultsFrozen ? (e.rank ?? snap?.rank ?? null) : null;
              const entryBadges = resultsFrozen ? (e.badges?.length ? e.badges : badgesByProject.get(e.game.id) || []) : [];
              const critScores = resultsFrozen ? (e.scores && Object.keys(e.scores).length ? e.scores : snap?.criteria_scores || {}) : {};
              const finalScore = resultsFrozen ? (e.final_score ?? snap?.final_score ?? e.overall ?? null) : null;
              const juryScore = resultsFrozen ? (e.jury_score ?? snap?.jury_score ?? null) : null;
              const commScore = resultsFrozen ? (e.community_bayes ?? snap?.community_bayes ?? null) : null;
              const votersCount = resultsFrozen && snap ? snap.valid_voters : e.voters;
              return (
                <div key={e.game.id} id={`entry-${e.game.id}`} className="hc-col" style={{ gap: 10 }}>
                  {entryRank != null && (
                    <div className="hc-row wrap" style={{ gap: 6 }}>
                      <Badge tone="key" style={keyStyle(e.game.slug)}>#{entryRank}</Badge>
                      {entryBadges.length > 0 && <JamBadgePills badges={entryBadges} limit={2} />}
                    </div>
                  )}
                  {entryRank == null && entryBadges.length > 0 && <JamBadgePills badges={entryBadges} limit={2} />}
                  <GameTile g={e.game} />
                  {resultsFrozen && (
                    <div className="surface-sub hc-col" style={{ gap: 4, padding: '10px 12px', borderRadius: 'var(--r-ctrl, 12px)' }}>
                      <span className="hc-small">
                        {finalScore != null ? <b>{t('Score {s}', '总分 {s}', { s: Number(finalScore).toFixed(2) })}</b> : null}
                        {finalScore != null ? ' · ' : ''}
                        {t('{n} voters', '{n} 位投票者', { n: num(votersCount) })}
                      </span>
                      {(juryScore != null || commScore != null) && (
                        <span className="hc-small hc-mute">
                          {juryScore != null ? t('Jury {s}', '评审团 {s}', { s: Number(juryScore).toFixed(2) }) : ''}
                          {juryScore != null && commScore != null ? ' · ' : ''}
                          {commScore != null ? t('Community {s}', '社区 {s}', { s: Number(commScore).toFixed(2) }) : ''}
                        </span>
                      )}
                      {Object.keys(critScores).length > 0 && (
                        <span className="hc-small hc-mute">
                          {j.criteria.map((c) => `${label(c)} ${critScores[c] != null ? Number(critScores[c]).toFixed(1) : '–'}`).join(' · ')}
                        </span>
                      )}
                    </div>
                  )}
                  {j.phase === 'voting' && !e.mine && user && (
                    e.played
                      ? <VoteBox slug={slug} e={e} criteria={j.criteria} label={label} onDone={() => void reload()} />
                      : <span className="hc-small">{minPlaySec > 30 ? t('Play for at least {sec} seconds to vote.', '游玩至少 {sec} 秒后即可投票。', { sec: minPlaySec }) : t('Play it to vote.', '玩过后即可投票。')}</span>
                  )}
                  {j.phase === 'voting' && e.mine && <span className="hc-small">{t('{n} voters so far', '目前 {n} 位投票者', { n: num(e.voters) })}</span>}
                  {open && e.mine && <div><Button size="sm" variant="ghost" onClick={() => void leave(e.game.id)} disabled={busy === 'leave'}>{t('Withdraw', '撤回')}</Button></div>}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {resultsFrozen && playerAwards.length > 0 && (
        <section className="hc-surface hc-pad hc-col" style={{ gap: 12 }}>
          <h2 style={{ fontSize: 'var(--fs-xl)' }}>{t('Player & voter honors', '玩家与投票者荣誉')}</h2>
          <JamBadgesList badges={playerAwards} />
        </section>
      )}

      {reportOpen && <ReportJamDialog slug={slug} title={j.title} onClose={() => setReportOpen(false)} />}
    </div>
  );
}

/** The store's featured event banner on Play Home (Key Colour .pl-jam). Shows upcoming and 0-entry official events too. */
export function JamShelf() {
  const lang = useLang();
  const { data } = useData<{ jam: Jam | null; games: GameCard[]; entry_count?: number }>(`/jams/featured?lang=${encodeURIComponent(lang)}`);
  if (!data?.jam) return null;
  const j = data.jam;
  const games = data.games || [];
  const ks = keyStyle(j.slug);
  const cover = games.find((g) => g.cover)?.cover;
  const target = j.phase === 'upcoming' ? j.starts_at : j.phase === 'voting' && j.voting_ends_at ? j.voting_ends_at : j.ends_at;
  const countNum = data.entry_count ?? j.entries ?? games.length;
  return (
    <section className="pl-jam" style={ks}>
      <div className="copy">
        <span className="hc-row wrap" style={{ gap: 8 }}>
          <Badge solid style={{ width: 'max-content' }}>{phaseLabel(j)}</Badge>
          {j.featured && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{t('HearthCade event', 'HearthCade 官方活动')}</Badge>}
          {j.featured && j.allow_free_entry && <Badge style={{ background: 'rgb(0 0 0 / .16)', color: 'inherit' }}>{t('Free entry pass', '免费参赛通行证')}</Badge>}
        </span>
        <h2 className="hc-display">{j.title}</h2>
        <p style={{ fontSize: 'var(--fs-lg)', maxWidth: '40ch' }}>
          {j.kind === 'jam'
            ? (j.theme ? t('Game jam · theme: {theme}', '游戏创作节 · 主题：{theme}', { theme: j.theme }) : j.phase === 'upcoming' ? t('Official game jam · theme revealed at start', '官方游戏创作节 · 开赛揭晓主题') : t('Game jam', '游戏创作节'))
            : t('Festival · until {date}', '游戏节 · 至 {date}', { date: date(j.ends_at) })}
        </p>
        <Countdown target={target} />
        <div className="hc-row wrap">
          <Button to={`/jams/${j.slug}`} size="lg" variant="onkey">
            {j.phase === 'voting' ? t('Vote', '投票') : j.phase === 'upcoming' ? t('See details', '查看详情') : t('Enter event', '进入游戏节')}
          </Button>
          <Button to="/jams" size="lg" variant="tint">{t('All events', '全部活动')}</Button>
        </div>
      </div>
      {cover ? <img src={cover} alt="" loading="lazy" /> : (
        <div style={{ display: 'grid', placeItems: 'center', padding: 40, background: 'rgb(0 0 0 / .12)' }} aria-hidden="true">
          <span className="hc-display" style={{ fontSize: countNum > 0 ? 120 : 48, opacity: 0.28, textAlign: 'center' }}>
            {countNum > 0 ? countNum : j.phase === 'upcoming' ? t('Coming soon', '即将开始') : t('Open now', '现已开放')}
          </span>
        </div>
      )}
    </section>
  );
}

/** The Creator console's panel for jams and festivals. */
export function ConsoleJams() {
  const { data } = useData<{ current: Jam[]; past: Jam[] }>(jamsPath(useLang()));
  if (!data) return <ConsoleJamsSkeleton />;
  const open = data.current.filter((j) => j.phase === 'entries' || j.phase === 'running' || j.phase === 'upcoming').slice(0, 4);
  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Jams and festivals', '游戏创作节与游戏节')}</h3>
        <span className="hc-spacer" />
        <Link className="hc-link hc-small" to="/jams">{t('All events', '全部活动')} →</Link>
      </header>
      {open.length ? (
        <div className="ap-list">
          {open.map((j) => (
            <div key={j.id}>
              <span>
                <b>{j.title}</b>
                <small>{(j.kind === 'festival' ? t('Festival', '游戏节') : t('Game jam', '游戏创作节')) + ' · ' + phaseLabel(j)}</small>
              </span>
              <span className="r">
                <Button to={`/jams/${j.slug}`} size="sm" variant={j.phase === 'upcoming' ? 'secondary' : 'primary'}>
                  {j.phase === 'upcoming' ? t('See details', '查看详情') : t('Enter a game', '参加活动')}
                </Button>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="hc-mute hc-small">{t('No event is taking entries right now. When a jam or festival opens, it shows here with a button to enter your game.', '目前没有活动在接受投稿。有游戏创作节或游戏节开放时，会在这里显示，并附有参加按钮。')}</p>
      )}
    </section>
  );
}

const JamHeroSkeleton = ({ directory = false, canHost = false }: { directory?: boolean; canHost?: boolean }) => (
  <section className="pl-jam">
    <div className="copy">
      <div className="hc-row wrap"><Sk kind="tag" className="sk-badge" /><Sk kind="tag" w={108} className="sk-badge" /></div>
      <h1 className="hc-display"><SkLines lines={2} w="min(420px, 95%)" last="min(320px, 68%)" /></h1>
      <p style={{ fontSize: 'var(--fs-lg)', maxWidth: '42ch' }}><SkLines lines={directory ? 2 : 1} /></p>
      <div className="pl-count">
        {[0, 1, 2].map((i) => <div key={i}><b><SkT w={40} /></b><span><SkT w={24} /></span></div>)}
      </div>
      {directory && <div className="hc-row wrap"><SkBtn w={174} size="lg" />{canHost && <SkBtn w={180} size="lg" />}</div>}
    </div>
    <div className={`pl-jam-media${directory ? ' is-count' : ''}`}><Sk kind="box" className="art" /></div>
  </section>
);

export const JamsSkeleton = ({ canHost = false }: { canHost?: boolean } = {}) => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <JamHeroSkeleton directory canHost={canHost} />
    <section className="pl-sec">
      <SectionHead title={t('On now and coming up', '进行中与即将开始')} />
      <div className="pl-grid">
        {[0, 1, 2].map((i) => <div className="pl-poster" key={i} style={{ minHeight: 280 }}>
          <div className="row"><Sk kind="tag" w={100} className="pill" /></div>
          <div className="hc-col" style={{ gap: 10 }}>
            <div className="row" style={{ alignItems: 'flex-end' }}><h3 style={{ fontSize: 'clamp(28px, 3vw, 42px)' }}><SkT w="5ch" /></h3><Sk kind="dot" className="round" /></div>
            <small><SkT w="75%" /></small>
          </div>
        </div>)}
      </div>
    </section>
  </Skeleton>
);

export const JamSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <JamHeroSkeleton />
    <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
      <p style={{ fontSize: 'var(--fs-lg)' }}><SkLines lines={2} /></p>
      <dl className="pl-facts">
        {[0, 1, 2, 3, 4].map((i) => <div key={i}><dt><SkT w={76} /></dt><dd><SkT w={96} /></dd></div>)}
      </dl>
      <p className="hc-small"><SkT w="75%" /></p>
    </section>
    <section className="pl-sec">
      <SectionHead title={<SkT w="7ch" />} note={<SkT w={64} />} />
      <div className="pl-grid">{[0, 1, 2, 3].map((i) => <SkGame key={i} />)}</div>
    </section>
  </Skeleton>
);

export const ConsoleJamsSkeleton = () => (
  <section className="ap-panel">
    <header><h3>{t('Jams and festivals', '游戏创作节与游戏节')}</h3></header>
    <p className="hc-mute hc-small"><SkLines lines={2} /></p>
  </section>
);

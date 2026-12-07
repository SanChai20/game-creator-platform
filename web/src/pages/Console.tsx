// Creator Console (/console): quiet software dashboard with .ap-head, .ap-stats, .ap-cards project grid, readiness & agents.
import { useEffect, useState } from 'react';
import { ago, api, date, Fail, Link, num, price, t, usd, useAct, useApp, useData, count } from '../lib';
import { ConsoleJams, ConsoleJamsSkeleton } from '../jam-ui';
import { Badge, Button, CheckRow, Code, Icon, ListPager, Notice, Segmented, Select, Stat, StatusBadge, keyStyle } from '../ui';
import { Skeleton, Sk, SkBtn, SkT } from '../ui/skeleton';
import { ConnectChoice, starterPrompt } from './Creators';

const PER = 20;
const AGENT_PER = 8;

interface AgentProject { id: string; slug: string | null; title: string | null; status: string }
interface AgentGrant {
  id: string; client: string; scope: string[]; created_at: number; expires_at: number | null;
  project_scope?: 'all' | 'selected'; projects?: AgentProject[] | null;
}

function ConsoleHeading({ name }: { name?: string }) {
  return (
    <div className="ap-head">
      <div>
        <h1>{t('Hello', '你好')}, {name || <SkT w={160} />}</h1>
        <p>{t('Your games, recent performance, and connected agents.', '你的全部项目、近期表现与已连接的智能体。')}</p>
      </div>
      <div className="acts">
        <Button to="/console/earnings"><Icon kind="coin" />{t('Earnings', '收益')}</Button>
        <Button to="/console/workbench" variant="primary"><Icon kind="wand" />{t('Open Web Workbench', '打开网页工作台')}</Button>
      </div>
    </div>
  );
}

const ProjectCardsSkeleton = () => (
  <Skeleton className="ap-cards">
    {[0, 1, 2, 3].map((i) => (
      <div key={i} className="ap-pcard">
        <span className="hc-cover sk" />
        <span className="b">
          <b><SkT w={140} /></b>
          <span className="row"><Sk kind="tag" w={60} /><SkT w={100} /></span>
        </span>
      </div>
    ))}
  </Skeleton>
);

const ConsoleAgentRowsSkeleton = () => (
  <Skeleton className="ap-list">
    {[0, 1].map((i) => (
      <div key={i}>
        <Sk kind="box" className="ap-ic" w={40} h={40} />
        <span><b><SkT w={90} /></b><small><SkT w={140} /></small></span>
        <span className="r"><SkBtn size="sm" w={66} /></span>
      </div>
    ))}
  </Skeleton>
);

function ConsoleConnectPanel({ pending }: { pending?: boolean }) {
  return (
    <section className="ap-panel" id="connect">
      <header>
        <h3>{t('Work with your agent', '与你的智能体协作')}</h3>
        <span className="hc-spacer" />
        <Button to="/docs#connect" size="sm">{t('Setup guides', '配置指南')} →</Button>
      </header>
      <ConnectChoice pending={pending} />
    </section>
  );
}

export function Console() {
  const { user: me } = useApp(), { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>('/console/overview?projects=0');

  const [q, setQ] = useState(''), [debouncedQ, setDebouncedQ] = useState(''), [st, setSt] = useState('all'), [order, setOrder] = useState('updated'), [page, setPage] = useState(1);
  useEffect(() => { const h = setTimeout(() => setDebouncedQ(q.trim()), 200); return () => clearTimeout(h); }, [q]);
  useEffect(() => { setPage(1); }, [debouncedQ, st, order]);

  const projPath = `/console/projects?q=${encodeURIComponent(debouncedQ)}&status=${encodeURIComponent(st)}&sort=${encodeURIComponent(order)}&page=${page}&per_page=${PER}`;
  const proj = useData<{ projects: any[]; total: number; pages: number; counts: { all: number; live: number; draft: number; offline: number } }>(projPath);

  const [agentPage, setAgentPage] = useState(1);
  const agents = useData<{ agents: AgentGrant[]; total: number; pages: number }>(`/console/agents?page=${agentPage}&per_page=${AGENT_PER}`);
  useEffect(() => {
    if (agents.data && agentPage > agents.data.pages) setAgentPage(agents.data.pages);
  }, [agents.data, agentPage]);

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <ConsoleSkeleton nag={!!me?.creator && !me?.two_factor} name={me?.name} />;

  const u = data.user;
  const stats = data.stats || { total_games: 0, live_games: 0, total_plays: 0, total_minutes: 0, skills_shared: data.skills_shared || 0 };
  const counts = proj.data?.counts;
  const totalOwned = counts?.all ?? stats.total_games;
  const projects = proj.data?.projects || [];
  const revoke = (id: string) => act('rv' + id, async () => { await api(`/console/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }); await agents.reload(); }, t('Access revoked.', '已撤销访问权限。'));

  return (
    <div className="ap-flow">
      <ConsoleHeading name={u.name} />

      {u.license?.plan === 'term' && u.license.until && u.license.until - Date.now() < 30 * 86400000 && (
        <Notice tone="info" title={t('Your creator license ends on {date}', '你的创作者许可将于 {date} 到期', { date: date(u.license.until) })} actions={<Button size="sm" to="/license">{t('View license', '查看许可')}</Button>}>
          {t('After that the console closes until you get a new license. Your live games stay live.', '之后控制台会关闭，直到你获取新许可。已上线的游戏会继续上线。')}
        </Notice>
      )}
      {u.creator && !me?.two_factor && <ProtectNotice />}

      <div className="ap-stats">
        <Stat label={t('Games', '游戏')} value={stats.total_games} sub={`${stats.live_games} ${t('live', '款已上线')}`} />
        <Stat label={t('Plays', '游玩次数')} value={num(stats.total_plays)} sub={`${num(stats.total_minutes)} ${t('minutes played', '分钟游玩时长')}`} />
        <Stat label={t('Game sales', '游戏销量')} value={num(data.sales.n)} sub={`${usd(data.sales.net)} ${t('earned', '累计收益')}`} />
        <Stat to="/creator-store" label={t('Skill sales', '技能销量')} value={num(data.skill_sales?.n || 0)} sub={`${usd(data.skill_sales?.net || 0)} ${t('earned', '累计收益')}`} />
        <Stat to="/console/earnings" label={t('Available', '可提现')} value={usd(data.balance.available)} sub={data.balance.pending > 0 ? `${usd(data.balance.pending)} ${t('pending', '待结算')}` : t('Open earnings', '查看收益')} />
      </div>

      {/* Projects grid */}
      <section className="ap-sec">
        <header>
          <h2>{t('Your games', '你的游戏')}</h2>
          <span className="hc-spacer" />
          {totalOwned > 2 && (
            <div className="hc-row wrap" style={{ gap: 10 }}>
              <div className="hc-search" style={{ width: 'min(260px, 100%)' }}>
                <Icon kind="search" />
                <input className="hc-input" type="search" placeholder={t('Search {n} games', '搜索 {n} 款游戏', { n: totalOwned })} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('Search your games', '搜索你的游戏')} />
              </div>
              <Segmented
                className="ap-scroll-seg"
                label={t('Status', '状态')}
                value={st}
                onChange={setSt}
                options={[
                  ['all', `${t('All', '全部')}${counts ? ` ${counts.all}` : ''}`],
                  ['live', `${t('Live', '已上线')}${counts ? ` ${counts.live}` : ''}`],
                  ['draft', `${t('Draft', '草稿')}${counts ? ` ${counts.draft}` : ''}`],
                  ['offline', `${t('Offline', '已下线')}${counts ? ` ${counts.offline}` : ''}`],
                ]}
              />
              <Select value={order} onChange={(e) => setOrder(e.target.value)} aria-label={t('Sort', '排序')} style={{ width: 'auto' }}>
                <option value="updated">{t('Recently updated', '最近更新')}</option>
                <option value="plays">{t('Most played', '最多游玩')}</option>
                <option value="title">{t('Title A–Z', '标题 A–Z')}</option>
              </Select>
            </div>
          )}
        </header>

        {proj.error && !proj.data && <Fail error={proj.error} retry={proj.reload} />}
        {((proj.loading && !proj.data) || proj.stale) && <ProjectCardsSkeleton />}

        {proj.data && !proj.stale && totalOwned > 0 && !projects.length && (
          <div className="ap-panel"><p className="hc-mute">{t('No game matches that.', '没有符合条件的游戏。')}</p></div>
        )}

        {proj.data && !proj.stale && totalOwned > 0 && projects.length > 0 && (
          <>
            <div className="ap-cards">
              {projects.map((p) => {
                const ks = keyStyle(p.slug || p.id);
                return (
                  <Link key={p.id} to={`/console/p/${p.id}`} className="ap-pcard">
                    <span className="hc-cover" style={ks}>
                      {p.cover ? <img src={p.cover} alt="" loading="lazy" /> : (
                        <span className="ap-pcard-title" aria-hidden="true">
                          <span className="clip2">{p.title}</span>
                        </span>
                      )}
                    </span>
                    <span className="b">
                      <b>{p.title}</b>
                      <span className="row">
                        <StatusBadge status={p.status} />
                        <span>
                          {p.live_version ? `v${p.live_version}` : p.preview_version ? `${t('preview', '预览')} v${p.preview_version}` : t('not published', '未发布')}
                          {p.live_version && p.preview_version && p.preview_version !== p.live_version && p.preview_check ? (
                            ` · ${p.preview_check.ok
                              ? t('candidate v{v} ready', '候选 v{v} 已通过', { v: p.preview_version })
                              : p.preview_check.pending
                                ? t('candidate v{v} checking', '候选 v{v} 验证中', { v: p.preview_version })
                                : t('candidate v{v} failed', '候选 v{v} 失败', { v: p.preview_version })}`
                          ) : ''}
                          {' · '}{count(p.plays, 'play', 'plays', '次游玩')}
                          {p.price_cents > 0 ? ` · ${price(p.price_cents)}` : ''}
                        </span>
                      </span>
                    </span>
                  </Link>
                );
              })}
              <Link to="/console/workbench" className="ap-pcard new">
                <i><Icon kind="plus" /></i>
                <span>{t('Open Web Workbench', '打开网页工作台')}</span>
              </Link>
            </div>
            <ListPager flush page={page} total={proj.data.total} perPage={PER} onPage={setPage} />
          </>
        )}

        {proj.data && !proj.stale && totalOwned === 0 && (
          <div className="ap-panel" style={{ gap: 16 }}>
            <h3>{t('No games yet', '还没有游戏')}</h3>
            <p>{t('Games are made by your agent, not in this console. Connect it, then ask for a game. The platform hosts web games only: games that run in a browser page, not native, mobile, console or desktop builds.', '游戏由你的智能体创作，而不是在控制台里手动创建。先连接智能体，再让它为你做一款游戏。平台仅托管网页游戏，即在浏览器页面中运行的游戏，不接受原生、移动端、主机或桌面端构建。')}</p>
            <Code text={starterPrompt()} />
            <div><Button to="/console/workbench" variant="primary"><Icon kind="wand" />{t('Open Web Workbench', '打开网页工作台')}</Button></div>
          </div>
        )}
      </section>

      {/* Secondary 2-column workspace panels */}
      <div className="ap-split even">
        <div className="hc-col" style={{ gap: 16 }}>
          {projects.length > 0 && <PublishReadinessCard projects={projects} />}
          <ConsoleJams />
          <CreatorStoreCard shared={stats.skills_shared} />
        </div>

        <div className="hc-col" style={{ gap: 16 }}>
          <ConsoleConnectPanel />

          <section className="ap-panel">
            <header>
              <h3>{AGENTS()}</h3>
              <span className="hc-spacer" />
              {agents.data && agents.data.total > 0 && <Badge tone="accent">{num(agents.data.total)}</Badge>}
            </header>
            {agents.error && !agents.data ? (
              <Notice
                tone="bad"
                title={t('Could not load connected agents', '未能加载已连接的智能体')}
                actions={<Button size="sm" onClick={() => void agents.reload()} disabled={agents.loading}>{t('Retry', '重试')}</Button>}
              >
                {agents.error.message}
              </Notice>
            ) : agents.loading && !agents.data ? (
              <ConsoleAgentRowsSkeleton />
            ) : (
              <>
                {agents.error && agents.data && (
                  <Notice
                    tone="warn"
                    title={t('Could not refresh connected agents', '刷新已连接智能体失败')}
                    actions={<Button size="sm" onClick={() => void agents.reload()} disabled={agents.loading}>{t('Retry', '重试')}</Button>}
                  >
                    {agents.error.message}
                  </Notice>
                )}
                {agents.data?.agents.length ? (
                  <div className="ap-list">
                    {agents.data.agents.map((a) => {
                      const scoped = a.project_scope === 'selected';
                      const list = a.projects || [];
                      return (
                        <div key={a.id}>
                          <span className="ap-ic accent"><Icon kind="code" /></span>
                          <span>
                            <b>{a.client}</b>
                            <small>
                              {scoped
                                ? (list.length === 1 ? t('1 project', '1 个项目') : t('{n} projects', '{n} 个项目', { n: list.length }))
                                : t('All projects', '所有项目')}
                              {' · '}{t('connected', '连接于')} {date(a.created_at)}
                              {a.expires_at ? ` · ${t('expires', '到期')} ${date(a.expires_at)}` : ''}
                            </small>
                            {scoped && list.length > 0 && (
                              <span className="hc-row wrap" style={{ gap: 6, marginTop: 6 }}>
                                {list.slice(0, 5).map((p) => (
                                  p.title && p.status !== 'removed'
                                    ? <Link key={p.id} to={`/console/p/${p.id}`} className="hc-badge">{p.title}</Link>
                                    : <span key={p.id} className="hc-badge">{p.title || t('Removed project', '已移除项目')}</span>
                                ))}
                                {list.length > 5 && <span className="hc-badge">+{list.length - 5}</span>}
                              </span>
                            )}
                          </span>
                          <span className="r">
                            <Button size="sm" variant="danger" onClick={() => revoke(a.id)} disabled={busy === 'rv' + a.id}>{t('Revoke', '撤销')}</Button>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="hc-mute">{t('No agent has access to your account.', '目前没有智能体可以访问你的账户。')}</p>
                )}
              </>
            )}
            {agents.data && <ListPager flush compact page={agentPage} total={agents.data.total} perPage={AGENT_PER} onPage={setAgentPage} />}
          </section>
        </div>
      </div>
    </div>
  );
}

const AGENTS = () => t('Connected agents', '已连接的智能体');

function PublishReadinessCard({ projects }: { projects: any[] }) {
  const target = projects.find((p) => p.preview_check && !p.preview_check.ok)
    || projects.find((p) => p.status === 'draft' || (p.preview_version && p.preview_version !== p.live_version))
    || projects[0];
  if (!target) return null;
  const pc = target.preview_check as { version: number; status: string; stage: string | null; ok: boolean; pending: boolean; summary: string | null } | null | undefined;
  const hasCandidate = !!target.preview_version && (!target.live_version || target.preview_version !== target.live_version || !!pc);
  const candOk = pc ? pc.ok : (!!target.live_version && !target.preview_version);
  const candTitle = pc
    ? (pc.ok
      ? t('Candidate v{v} verified', '候选版本 v{v} 验证通过', { v: pc.version })
      : pc.pending
        ? t('Candidate v{v} verifying', '候选版本 v{v} 验证中', { v: pc.version })
        : t('Candidate v{v} failed verification', '候选版本 v{v} 验证失败', { v: pc.version }))
    : target.preview_version
      ? t('Candidate v{v} deployed', '候选版本 v{v} 已部署', { v: target.preview_version })
      : target.live_version
        ? t('Browser build deployed', '已部署可预览版本')
        : t('Browser build deployed', '已部署可预览版本');
  const candDetail = pc
    ? (pc.ok
      ? t('Candidate v{v} passed verification checks', '候选版本 v{v} 已通过验证检查', { v: pc.version })
      : pc.pending
        ? (pc.summary || t('Running automated browser checks', '正在运行自动化浏览器验证'))
        : (pc.summary || t('Verification failed; inspect the report before publishing', '验证失败，发布前请先查看验证报告')))
    : target.preview_version
      ? t('Preview v{v} uploaded; check verification status in project', '预览版本 v{v} 已上传，请在项目中查看验证状态', { v: target.preview_version })
      : target.live_version
        ? t('Live version v{v} verified', '线上版本 v{v} 已通过验证', { v: target.live_version })
        : t('Deploy a preview build from your agent', '通过智能体部署预览版本');
  const steps = [
    { ok: !!target.cover, title: t('Cover artwork', '封面图'), detail: target.cover ? t('16:9 cover image attached', '已配置 16:9 封面图') : t('Add a 16:9 cover in project settings', '请在项目设置中添加 16:9 封面') },
    { ok: candOk, title: candTitle, detail: candDetail, reportTo: hasCandidate ? `/console/p/${target.id}#versions` : undefined },
    { ok: target.status === 'live' && !!target.live_version, title: t('Published to Play store', '已上架至游玩站'), detail: target.live_version ? t('Live at v{v}', '线上当前版本 v{v}', { v: target.live_version }) : t('Promote preview when checks pass', '验证通过后即可发布上线') },
  ];
  const doneCount = steps.filter((s) => s.ok).length;
  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Publish readiness', '发布就绪度')}</h3>
        <span className="hc-spacer" />
        <Badge tone={doneCount === steps.length ? 'good' : pc && !pc.ok && !pc.pending ? 'bad' : 'warn'}>{doneCount} / {steps.length}</Badge>
      </header>
      <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
        <b style={{ overflowWrap: 'anywhere' }}>{target.title}</b>
        <span className="hc-row wrap" style={{ gap: 6 }}>
          {target.live_version && <Badge tone="good">{t('Live v{v}', '线上 v{v}', { v: target.live_version })}</Badge>}
          {pc && target.preview_version && target.preview_version !== target.live_version && (
            <Badge tone={pc.ok ? 'good' : pc.pending ? 'warn' : 'bad'}>
              {pc.ok
                ? t('Candidate v{v} verified', '候选 v{v} 通过', { v: pc.version })
                : pc.pending
                  ? t('Candidate v{v} verifying', '候选 v{v} 验证中', { v: pc.version })
                  : t('Candidate v{v} failed', '候选 v{v} 失败', { v: pc.version })}
            </Badge>
          )}
          <StatusBadge status={target.status} />
        </span>
      </div>
      <div className="ap-steps">
        {steps.map((s) => (
          <div key={s.title} className={s.ok ? 'done' : 'todo'}>
            <i>{s.ok ? <Icon kind="check" /> : '!'}</i>
            <span>
              <b style={{ display: 'block' }}>{s.title}</b>
              <small className="hc-mute">{s.detail}</small>
              {s.reportTo && (
                <div style={{ marginTop: 4 }}>
                  <Link to={s.reportTo} className="hc-link hc-small">{t('View verification report', '查看验证报告')} →</Link>
                </div>
              )}
            </span>
          </div>
        ))}
      </div>
      <div className="hc-row wrap">
        <Button size="sm" variant="primary" to={`/console/p/${target.id}`}>{t('Open project', '打开项目')} →</Button>
        {hasCandidate && <Button size="sm" variant="ghost" to={`/console/p/${target.id}#versions`}>{t('Verification report', '验证报告')}</Button>}
      </div>
    </section>
  );
}

function CreatorStoreCard({ shared }: { shared: number }) {
  return (
    <section className="ap-panel">
      <header><h3>{t('Creator Store', '创作者商店')}</h3></header>
      <p>{shared
        ? t('{n} of your live games share their build skill. Your agent keeps each one in step with every release.', '你有 {n} 款线上游戏分享了构建技能。智能体会在每次发布时同步更新。', { n: shared })
        : t('Share how your games are built as agent skills, free or for a price. A free skill lowers your game\'s platform cut.', '以智能体技能的形式分享游戏的制作方式，可免费或定价。免费技能会降低游戏的平台抽成。')}</p>
      <div className="hc-row wrap">
        <Button size="sm" variant="primary" to="/creator-store">{t('Open the Creator Store', '打开创作者商店')}</Button>
        <Button size="sm" to="/console/earnings">{t('Skill sales', '技能销量')}</Button>
      </div>
    </section>
  );
}

const ProtectNotice = () => (
  <Notice tone="info" title={t('Protect your creator account', '保护你的创作者账户')} actions={<Button size="sm" to="/account">{t('Turn on two-factor sign-in', '开启两步验证登录')}</Button>}>
    {t('Your games, earnings and connected agents are protected only by the code we email you. Two-factor sign-in adds a code from your phone.', '你的游戏、收益和已连接的智能体目前只靠邮箱验证码保护。两步验证登录会再增加一个手机验证码。')}
  </Notice>
);

export const ConsoleSkeleton = ({ nag, name }: { nag?: boolean; name?: string }) => (
  <Skeleton className="ap-flow">
    <ConsoleHeading name={name} />
    {nag && <ProtectNotice />}
    <div className="ap-stats">
      {[t('Games', '游戏'), t('Plays', '游玩次数'), t('Game sales', '游戏销量'), t('Skill sales', '技能销量'), t('Available', '可提现')].map((l, k) => (
        <Stat key={k} label={l} value={<SkT w={[30, 56, 30, 30, 70][k]} />} sub={<SkT w={[50, 110, 90, 120, 90][k]} />} />
      ))}
    </div>
    <section className="ap-sec">
      <header><h2>{t('Your games', '你的游戏')}</h2></header>
      <ProjectCardsSkeleton />
    </section>
    <div className="ap-split even">
      <div className="hc-col" style={{ gap: 16 }}>
        <ConsoleJamsSkeleton />
        <CreatorStoreCard shared={0} />
      </div>
      <div className="hc-col" style={{ gap: 16 }}>
        <ConsoleConnectPanel pending />
        <section className="ap-panel"><header><h3>{AGENTS()}</h3></header><ConsoleAgentRowsSkeleton /></section>
      </div>
    </div>
  </Skeleton>
);

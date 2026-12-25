// Creator Console (/console): quiet software dashboard with .ap-head, .ap-stats, .ap-cards project grid, readiness & agents.
import { lazy, Suspense, useEffect, useState } from 'react';
import { ago, api, date, Fail, Link, num, price, t, gbp, useAct, useApp, useData, count } from '../lib';
import { Badge, Button, Icon, ListPager, Notice, Segmented, Select, Stat, StatusBadge, keyStyle } from '../ui';
import { Skeleton, Sk, SkBtn, SkT } from '../ui/skeleton';
import { ConnectChoice } from './Creators';
// the shared-projects section loads with the Team page's code, only for accounts that are in a team
const SharedWithYou = lazy(() => import('./Team').then((m) => ({ default: m.SharedWithYou })));

const PER = 20;
const AGENT_PER = 8;
const PROJ_COUNT_KEY = 'gcp.proj.n';
// Remember how many project cards the last visit showed so the skeleton keeps the same grid height.
let lastProjectCount = (() => {
  try {
    const n = Number(sessionStorage.getItem(PROJ_COUNT_KEY));
    return n >= 1 && n <= PER ? n : 2;
  } catch {
    return 2;
  }
})();
function rememberProjectCount(n: number) {
  lastProjectCount = Math.max(1, Math.min(PER, n));
  try { sessionStorage.setItem(PROJ_COUNT_KEY, String(lastProjectCount)); } catch { /* private mode */ }
}

interface AgentProject { id: string; slug: string | null; title: string | null; status: string }
interface AgentGrant {
  id: string; client: string; scope: string[]; created_at: number; expires_at: number | null;
  project_scope?: 'all' | 'selected'; projects?: AgentProject[] | null;
}

function ConsoleHeading({ name, earningsAccess }: { name?: string; earningsAccess?: boolean }) {
  return (
    <div className="ap-head">
      <div>
        <h1>{t('Hello', '你好')}, {name || <SkT w={160} />}</h1>
        <p>{t('Your games, recent performance, and connected agents.', '你的全部项目、近期表现与已连接的智能体。')}</p>
      </div>
      <div className="acts">
        {earningsAccess
          ? <Button to="/console/earnings"><Icon kind="coin" />{t('Earnings and payouts', '收益与提现')}</Button>
          : <Button to="/license"><Icon kind="key" />{t('Creator license', '创作者许可')}</Button>}
        <Button to="/console/workbench" variant="primary"><Icon kind="wand" />{t('Open Workbench', '打开工作台')}</Button>
      </div>
    </div>
  );
}

const ProjectCardsSkeleton = ({ n = lastProjectCount, bare }: { n?: number; bare?: boolean }) => {
  const cards = (
    <>
      {Array.from({ length: Math.max(1, n) }, (_, i) => (
        <div key={i} className="ap-pcard">
          <span className="hc-cover sk" />
          <span className="b">
            <b><SkT w={140} /></b>
            <span className="row"><Sk kind="tag" className="sk-badge" w={60} /><SkT w={100} /></span>
          </span>
        </div>
      ))}
      <Link to="/console/workbench" className="ap-pcard new">
        <i><Icon kind="plus" /></i>
        <span>{t('Open Workbench', '打开工作台')}</span>
      </Link>
    </>
  );
  return bare ? <div className="ap-cards" aria-hidden="true">{cards}</div> : <Skeleton className="ap-cards">{cards}</Skeleton>;
};

const ConsoleAgentRowsSkeleton = ({ bare }: { bare?: boolean }) => {
  const rows = [0, 1].map((i) => (
    <div key={i}>
      <Sk kind="box" className="ap-ic" w={40} h={40} />
      <span><b><SkT w={90} /></b><small><SkT w={140} /></small></span>
      <span className="r"><SkBtn size="sm" w={66} /></span>
    </div>
  ));
  return bare ? <div className="ap-list" aria-hidden="true">{rows}</div> : <Skeleton className="ap-list">{rows}</Skeleton>;
};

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

/** All projects: the creator's own games and, when part of a team, projects shared with them and pending invitations. */
export function Console() {
  return <OwnerConsole />;
}

function OwnerConsole() {
  const { user: me } = useApp(), { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>('/console/overview?projects=0');

  const [q, setQ] = useState(''), [debouncedQ, setDebouncedQ] = useState(''), [st, setSt] = useState('all'), [order, setOrder] = useState('updated'), [page, setPage] = useState(1);
  useEffect(() => { const h = setTimeout(() => setDebouncedQ(q.trim()), 200); return () => clearTimeout(h); }, [q]);
  useEffect(() => { setPage(1); }, [debouncedQ, st, order]);

  const projPath = `/console/projects?q=${encodeURIComponent(debouncedQ)}&status=${encodeURIComponent(st)}&sort=${encodeURIComponent(order)}&page=${page}&per_page=${PER}`;
  const proj = useData<{ projects: any[]; total: number; pages: number; counts: { all: number; live: number; draft: number; offline: number } }>(projPath);
  useEffect(() => {
    if (proj.data && !debouncedQ && st === 'all' && page === 1) {
      rememberProjectCount(proj.data.projects.length);
    }
  }, [proj.data, debouncedQ, st, page]);

  const [agentPage, setAgentPage] = useState(1);
  const agents = useData<{ agents: AgentGrant[]; total: number; pages: number }>(`/console/agents?page=${agentPage}&per_page=${AGENT_PER}`);
  useEffect(() => {
    if (agents.data && agentPage > agents.data.pages) setAgentPage(agents.data.pages);
  }, [agents.data, agentPage]);

  const earningsHint = !!(me?.creator || me?.earnings_access);
  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <ConsoleSkeleton nag={!!me?.creator && !me?.two_factor} name={me?.name} earningsAccess={earningsHint} />;

  const u = data.user;
  const earningsAccess = !!(me?.creator || me?.earnings_access || u?.creator || u?.earnings_access);
  const stats = data.stats || { total_games: 0, live_games: 0, total_plays: 0, total_minutes: 0, skills_shared: data.skills_shared || 0 };
  const counts = proj.data?.counts;
  const totalOwned = counts?.all ?? stats.total_games;
  const projects = proj.data?.projects || [];
  const revoke = (id: string) => act('rv' + id, async () => { await api(`/console/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }); await agents.reload(); }, t('Access revoked.', '已撤销访问权限。'));

  return (
    <div className="ap-flow">
      <ConsoleHeading name={u.name} earningsAccess={earningsAccess} />

      {u.license?.plan === 'term' && u.license.until && u.license.until - Date.now() < 30 * 86400000 && (
        <Notice tone="info" title={t('Your creator license ends on {date}', '你的创作者许可将于 {date} 到期', { date: date(u.license.until) })} actions={<Button size="sm" to="/license">{t('View license', '查看许可')}</Button>}>
          {t('After that you can still manage and publish free games and withdraw existing earnings; paid-game updates, pricing, the creator assistant, team invitations and hosting jams pause until you get a new license. Your live games stay live.', '到期后你仍可管理和发布免费游戏，并提现已有收益；付费游戏更新、定价与促销、创作者助手、团队邀请和主办活动会暂停，直到获取新许可。已上线的游戏会继续保持在线。')}
        </Notice>
      )}
      {u.creator && !me?.two_factor && <ProtectNotice />}

      {me?.team && <Suspense fallback={null}><SharedWithYou /></Suspense>}

      <div className="ap-stats">
        <Stat label={t('Games', '游戏')} value={stats.total_games} sub={`${stats.live_games} ${t('live', '款已上线')}`} />
        <Stat label={t('Plays', '游玩次数')} value={num(stats.total_plays)} sub={`${num(stats.total_minutes)} ${t('minutes played', '分钟游玩时长')}`} />
        {earningsAccess ? (
          <>
            <Stat label={t('Game sales', '游戏销量')} value={num(data.sales.n)} sub={`${gbp(data.sales.net)} ${t('earned', '累计收益')}`} />
            <Stat to="/creator-store" label={t('Skill sales', '技能销量')} value={num(data.skill_sales?.n || 0)} sub={`${gbp(data.skill_sales?.net || 0)} ${t('earned', '累计收益')}`} />
            <Stat to="/console/earnings" label={t('Payouts', '提现')} value={data.user?.seller_ready ? t('Profile added', '已填写资料') : t('Not set up', '未设置')} sub={data.user?.seller_ready ? t('Manage under Sales', '前往销售页管理') : t('Needed to withdraw earnings', '提现收益时需要')} />
          </>
        ) : (
          <>
            <Stat to="/creator-store" label={t('Skills shared', '已分享技能')} value={num(stats.skills_shared || 0)} sub={t('In the Creator Store', '在创作者商店中')} />
            <Stat to="/license" label={t('Creator license', '创作者许可')} value={t('Free tier', '免费创作')} sub={t('Upgrade for paid games, AI assistant and payouts', '升级解锁付费游戏、AI 助手与提现')} />
          </>
        )}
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

        {proj.error && (!proj.data || proj.stale) && <Fail error={proj.error} retry={proj.reload} />}
        {!proj.error && ((proj.loading && !proj.data) || proj.stale) && <ProjectCardsSkeleton n={proj.stale && projects.length ? projects.length : lastProjectCount} />}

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
                <span>{t('Open Workbench', '打开工作台')}</span>
              </Link>
            </div>
            <ListPager flush page={page} total={proj.data.total} perPage={PER} onPage={setPage} />
          </>
        )}

        {proj.data && !proj.stale && totalOwned === 0 && (
          <div className="ap-panel" style={{ gap: 16 }}>
            <h3>{t('Turn your first idea into a playable game', '把第一个想法做成可玩游戏')}</h3>
            <p>{t('HearthCade is built for fast iteration: open the Workbench or connect your agent below, describe a game idea, test the verified browser preview, and refine it version by version — or upload a web export with the CLI.', 'HearthCade 专为快速迭代而设计：打开工作台或在下方连接你的智能体，描述想法即可生成可试玩的浏览器预览，并逐版打磨上线；也可以通过命令行上传网页导出包。')}</p>
            <div className="hc-row wrap" style={{ gap: 10 }}>
              <Button to="/console/workbench" variant="primary"><Icon kind="wand" />{t('Open Workbench', '打开工作台')}</Button>
              <Button to="/docs">{t('Read the docs', '阅读文档')}</Button>
            </div>
            <p className="hc-small hc-mute">{t('Web games only: every build runs directly in a browser page (no native, mobile-store, console or desktop installers).', '仅支持网页游戏：在浏览器页面中直接运行（不接受原生、移动端安装包、主机或桌面端构建）。')}</p>
          </div>
        )}
      </section>

      {/* Secondary 2-column workspace panels */}
      <div className="ap-split even">
        <div className="hc-col" style={{ gap: 16 }}>
          <ConsoleConnectPanel />
          <CreatorStoreCard shared={stats.skills_shared} earningsAccess={earningsAccess} />
        </div>

        <div className="hc-col" style={{ gap: 16 }}>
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

function CreatorStoreCard({ shared, earningsAccess }: { shared: number; earningsAccess?: boolean }) {
  return (
    <section className="ap-panel">
      <header><h3>{t('Creator Store', '创作者商店')}</h3></header>
      <p>{shared
        ? t('{n} of your live games share their build skill. Your agent keeps each one in step with every release.', '你有 {n} 款线上游戏分享了构建技能。智能体会在每次发布时同步更新。', { n: shared })
        : t('Share how your games are built as agent skills, free or for a price. A free skill lowers your game\'s platform cut.', '以智能体技能的形式分享游戏的制作方式，可免费或定价。免费技能会降低游戏的平台抽成。')}</p>
      <div className="hc-row wrap">
        <Button size="sm" variant="primary" to="/creator-store">{t('Open the Creator Store', '打开创作者商店')}</Button>
        {earningsAccess && <Button size="sm" to="/console/earnings">{t('Skill sales', '技能销量')}</Button>}
      </div>
    </section>
  );
}

const ProtectNotice = () => (
  <Notice tone="info" title={t('Protect your creator account', '保护你的创作者账户')} actions={<Button size="sm" to="/account">{t('Turn on two-factor sign-in', '开启两步验证登录')}</Button>}>
    {t('Your games, earnings and connected agents are protected only by the code we email you. Two-factor sign-in adds a code from your phone.', '你的游戏、收益和已连接的智能体目前只靠邮箱验证码保护。两步验证登录会再增加一个手机验证码。')}
  </Notice>
);

export const ConsoleSkeleton = ({ nag, name, earningsAccess }: { nag?: boolean; name?: string; earningsAccess?: boolean }) => (
  <Skeleton className="ap-flow">
    <ConsoleHeading name={name} earningsAccess={earningsAccess} />
    {nag && <ProtectNotice />}
    <div className="ap-stats">
      <Stat label={t('Games', '游戏')} value={<SkT w={30} />} sub={<><SkT w={20} /> {t('live', '款已上线')}</>} />
      <Stat label={t('Plays', '游玩次数')} value={<SkT w={56} />} sub={<><SkT w={24} /> {t('minutes played', '分钟游玩时长')}</>} />
      {earningsAccess ? (
        <>
          <Stat label={t('Game sales', '游戏销量')} value={<SkT w={30} />} sub={<><SkT w={48} /> {t('earned', '累计收益')}</>} />
          <Stat label={t('Skill sales', '技能销量')} value={<SkT w={30} />} sub={<><SkT w={48} /> {t('earned', '累计收益')}</>} />
          <Stat label={t('Payouts', '提现')} value={<SkT w={70} />} sub={<SkT w={90} />} />
        </>
      ) : (
        <>
          <Stat label={t('Skills shared', '已分享技能')} value={<SkT w={30} />} sub={t('In the Creator Store', '在创作者商店中')} />
          <Stat label={t('Creator license', '创作者许可')} value={t('Free tier', '免费创作')} sub={t('Upgrade for paid games, AI assistant and payouts', '升级解锁付费游戏、AI 助手与提现')} />
        </>
      )}
    </div>
    <section className="ap-sec">
      <header><h2>{t('Your games', '你的游戏')}</h2></header>
      <ProjectCardsSkeleton bare />
    </section>
    <div className="ap-split even">
      <div className="hc-col" style={{ gap: 16 }}>
        <ConsoleConnectPanel pending />
        <CreatorStoreCard shared={0} earningsAccess={earningsAccess} />
      </div>
      <div className="hc-col" style={{ gap: 16 }}>
        <section className="ap-panel"><header><h3>{AGENTS()}</h3></header><ConsoleAgentRowsSkeleton bare /></section>
      </div>
    </div>
  </Skeleton>
);

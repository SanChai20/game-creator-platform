// The Creator front page (creator.hearthcade.com/): the pitch with the way a game goes live beside it, the studio's
// numbers for those who make games, the two ways to start, and a few skills from the Creator Store. Details are on /docs.
import type { ReactNode } from 'react';
import { Link, num, price, t, usd, useApp, useData } from '../lib';
import { Button, Code } from '../ui';
import { CountUp } from '../ui/count';
import { Icon, type IconKind } from '../ui/icons';
import { Skeleton, SkT } from '../ui/skeleton';
import { SectionHead, type StoreStats } from '../store';
import { SkillCard, type SkillEntry } from './CreatorStore';

interface HomeStatsData {
  stats: StoreStats;
}

const Fig = ({ label, children, after }: { label: ReactNode; children: ReactNode; after?: boolean }) => <div className={'ch-fig' + (after ? ' after' : '')}><span>{label}</span><b className="num">{children}</b></div>;

/** The studio at a glance for someone who makes games: games, plays, the balance and the latest projects. */
function CreatorWorkspaceStrip() {
  const { data: ov, loading: ovLoading } = useData<any>('/console/overview?projects=0');
  const { data: proj, loading: projLoading } = useData<{ projects: any[] }>('/console/projects?sort=updated&page=1&per_page=3');
  const stats = ov?.stats || { total_games: 0, live_games: 0, total_plays: 0, total_minutes: 0 };
  const projects = proj?.projects || [];
  const wait = ovLoading && !ov;
  return (
    <section>
      <SectionHead title={t('Your studio', '你的工作区')} to="/console" more={t('Open Console', '打开控制台')} />
      <div className="ch-ws surface">
        <Fig label={t('Games', '游戏')}>{wait ? <SkT w={40} /> : String(stats.total_games).padStart(2, '0')}</Fig>
        <Fig label={t('Plays', '游玩次数')}>{wait ? <SkT w={80} /> : num(stats.total_plays)}</Fig>
        <Fig label={t('Available', '可提现')}>{wait ? <SkT w={80} /> : usd(ov?.balance?.available || 0)}</Fig>
        <div className="ch-ws-recent">
          <b>{t('Recent projects', '最近项目')}</b>
          <div className="ch-ws-pills">
            {projLoading && !proj ? <SkT w={180} />
              : projects.length ? projects.map((p) => <Link key={p.id} to={`/console/p/${p.id}`} className="chip"><i className={'ch-pill-dot' + (p.status === 'live' ? ' live' : '')} aria-hidden="true" />{p.title}<i className="ch-chev" aria-hidden="true" /></Link>)
              : <Link to="/console/workbench" className="chip">{t('Open Web Workbench', '打开网页工作台')}<i className="ch-chev" aria-hidden="true" /></Link>}
          </div>
        </div>
      </div>
    </section>
  );
}

const STEPS = (): [IconKind, string][] => [
  ['link', t('Open Web Workbench or connect MCP', '打开网页工作台或接入 MCP')],
  ['code', t('Build inside your game folder', '智能体在本地项目中协作开发')],
  ['shield', t('Auto-verified in a real browser', '真实浏览器自动试玩验证')],
  ['ship', t('Ship live with instant rollback', '一键上架并支持随时回滚')],
];

const Hero = ({ actions }: { actions: ReactNode }) => (
  <section className="ch-hero">
    <div className="ch-hero-in">
      <h1>{t('Build and ship web games with AI.', '用 AI 智能体打造并发布网页游戏。')}</h1>
      <p className="ch-hero-sub">{t('Run agents in the Web Workbench or connect your own — auto-verified and live in one flow.', '在网页工作台编排智能体，或直连常用开发工具，自动验证并即刻上线。')}</p>
      <div className="ch-hero-act">{actions}</div>
    </div>
    <div className="ch-flow surface" aria-label={t('How a game goes live', '游戏上线的过程')}>
      <div className="ch-flow-head">
        <h2>{t('Studio workflow', '创作发布流程')}</h2>
        <Link to="/docs" className="ch-flow-doc" aria-label={t('Docs', '文档')} title={t('Docs', '文档')}><Icon kind="book" /></Link>
      </div>
      <ol className="ch-steps">
        {STEPS().map(([icon, title], idx) => (
          <li key={title} className="ch-step">
            <span className="ch-ico" aria-hidden="true"><Icon kind={icon} /></span>
            <b className="grow">{title}</b>
            <span className="ch-step-n" aria-hidden="true">{String(idx + 1).padStart(2, '0')}</span>
          </li>
        ))}
      </ol>
    </div>
  </section>
);

export function CreatorHome() {
  const { config, user } = useApp(), s = config.settings;
  const keep = 100 - Number(s.platform_fee_percent ?? 10);
  const { data: homeData } = useData<HomeStatsData>('/home');
  const { data: skillsData, loading: skillsLoading } = useData<{ skills: SkillEntry[] }>('/creator-store?per_page=6&sort=popular');
  const st = homeData?.stats;
  const skills = skillsData?.skills || [];

  return (
    <div className="store creator-home">
      <div className="wrap">
        <Hero actions={<>
          <Button to="/console/workbench" variant="primary" size="lg">{t('Open Web Workbench', '打开网页工作台')} <em aria-hidden="true">→</em></Button>
          {user?.creator && <Button to="/console" size="lg">{t('Console', '控制台')}</Button>}
          <Button to="/docs" variant="ghost" size="lg">{t('Docs', '文档')}</Button>
        </>} />

        {user?.makes_games && <CreatorWorkspaceStrip />}

        {/* what the platform promises, in a quiet band */}
        <div className={'ch-metrics' + (user?.makes_games ? ' after-ws' : '')}>
          <Fig label={s.paid_games_enabled ? t('creator revenue share', '创作者销售分成') : t('lifetime license', '终身许可')}>{s.paid_games_enabled ? `${keep}%` : price(s.license_lifetime_cents)}</Fig>
          <Fig label={t('human review queues', '人工审核排队')}>0</Fig>
          <Fig label={st && st.games > 0 ? t('Games live', '在线游戏') : t('prompt to playable', '句话到可玩游戏')} after={!(st && st.games > 0)}>{st && st.games > 0 ? <CountUp value={num(st.games)} /> : '1'}</Fig>
        </div>

        <section>
          <SectionHead title={t('Start building', '开始创作')} to="/docs#connect" more={t('Setup guides', '配置指南')} />
          <div className="ch-ways">
            <div className="ch-way surface">
              <span className="ch-ico lg" aria-hidden="true"><Icon kind="desk" /></span>
              <div className="ch-way-b">
                <div className="row s"><h3>{t('Web Workbench', '网页工作台')}</h3><span className="way-tag">{t('Recommended', '推荐')}</span></div>
                <p>{t('Coordinate Claude, Codex, and other agents in your browser with live preview and approvals.', '在浏览器中编排 Claude、Codex 等智能体团队，实时预览与审批。')}</p>
                <Link to="/console/workbench" className="sh-all">{t('Open Web Workbench', '打开网页工作台')} <em aria-hidden="true">→</em></Link>
              </div>
            </div>
            <div className="ch-way surface">
              <span className="ch-ico lg" aria-hidden="true"><Icon kind="link" /></span>
              <div className="ch-way-b">
                <h3>{t('Connect your own agent', '直连你的智能体')}</h3>
                <p>{t('Add HearthCade MCP to Claude, ChatGPT, Codex, or Cursor.', '在 Claude、ChatGPT、Codex 或 Cursor 中直接接入 HearthCade MCP。')}</p>
                <Code text={`claude mcp add --transport http game-creator ${config.mcp_url}`} />
                <Link to="/docs#connect" className="sh-all">{t('Setup guides', '配置指南')} <em aria-hidden="true">→</em></Link>
              </div>
            </div>
          </div>
        </section>

        <section>
          <SectionHead title={t('Creator Store', '创作者商店')} to="/creator-store" more={t('All skills', '全部技能')} />
          {skillsLoading && !skillsData ? (
            <Skeleton className="ch-skills">{[0, 1, 2].map((i) => <div key={i} className="skill-card surface"><div className="thumb sk" /><div className="skill-card-body"><SkT w={140} /><SkT w={90} /></div></div>)}</Skeleton>
          ) : skills.length > 0 ? (
            <div className="ch-skills">{skills.slice(0, 3).map((e) => <SkillCard key={e.game.id} e={e} />)}</div>
          ) : (
            <div className="ch-way surface">
              <span className="ch-ico lg" aria-hidden="true"><Icon kind="spark" /></span>
              <div className="ch-way-b row wrapx between">
                <p>{t('Explore or share agent build skills.', '探索或分享智能体构建技能。')}</p>
                <Button to="/creator-store" size="sm" variant="primary">{t('Open Creator Store', '打开创作者商店')} <em aria-hidden="true">→</em></Button>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/** Creator homepage outline while the app starts (never calls useApp). */
export const CreatorHomeSkeleton = () => (
  <Skeleton className="store creator-home">
    <div className="wrap">
      <Hero actions={<><SkT w={180} /><SkT w={120} /></>} />
    </div>
  </Skeleton>
);

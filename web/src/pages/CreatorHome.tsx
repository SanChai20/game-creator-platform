// Creator Studio home (`creator.hearthcade.com` · Taste Skill `white-link-blue` + `Instrument Sans` / `DM Mono`
// + `centred` hero + `painterly-landscape` studio frame + `counter-rolls` odometer + `pinned-chapters` workflow).
import type { ReactNode } from 'react';
import { Link, num, price, t, usd, useApp, useData } from '../lib';
import { Button, Code } from '../ui';
import { Icon } from '../ui/icons';
import { Skeleton, SkT } from '../ui/skeleton';
import { SectionHead, type StoreStats } from '../store';
import { BrandMark } from '../taste-fx';
import { CreatorHeroStage, CreatorPipelineDiagram, CreatorProofStrip, CreatorWorkflowChapters, ToolMarks } from '../taste-studio';
import { SkillCard, type SkillEntry } from './CreatorStore';

interface HomeStatsData {
  stats: StoreStats;
}

const Fig = ({ label, children, after }: { label: ReactNode; children: ReactNode; after?: boolean }) => (
  <div className={'ch-fig' + (after ? ' after' : '')}>
    <span>{label}</span>
    <b className="num">{children}</b>
  </div>
);

/** The studio at a glance for signed-in makers: games, plays, balance, and recent projects. */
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
              : projects.length ? projects.map((p) => (
                <Link key={p.id} to={`/console/p/${p.id}`} className="chip">
                  <i className={'ch-pill-dot' + (p.status === 'live' ? ' live' : '')} aria-hidden="true" />
                  {p.title}
                  <i className="ch-chev" aria-hidden="true" />
                </Link>
              ))
              : <Link to="/console/workbench" className="chip">{t('Open Web Workbench', '打开网页工作台')}<i className="ch-chev" aria-hidden="true" /></Link>}
          </div>
        </div>
      </div>
    </section>
  );
}

export function CreatorHome() {
  const { config, user } = useApp(), s = config.settings;
  const keep = 100 - Number(s.platform_fee_percent ?? 10);
  const { data: homeData } = useData<HomeStatsData>('/home');
  const { data: skillsData, loading: skillsLoading } = useData<{ skills: SkillEntry[] }>('/creator-store?per_page=6&sort=popular');
  const st = homeData?.stats;
  const skills = skillsData?.skills || [];

  const proof = [
    {
      label: s.paid_games_enabled ? t('creator revenue share', '创作者销售分成') : t('lifetime license', '终身许可'),
      value: s.paid_games_enabled ? `${keep}%` : price(s.license_lifetime_cents),
    },
    { label: t('human review queues', '人工审核排队'), value: '0' },
    {
      label: st && st.games > 0 ? t('Games live', '在线游戏') : t('prompt to playable', '句话到可玩游戏'),
      value: st && st.games > 0 ? num(st.games) : '1',
      after: !(st && st.games > 0),
    },
  ];

  return (
    <div className="ch-page">
      {/* Screen 1: Taste Skill `centred` hero + `bg-topglow` + `painterly-landscape` studio frame */}
      <section className="ch-hero-band">
        <div className="wrap">
          <div className="ch-hero-centred ts-enter">
            <span className="ch-status-pill">
              <i aria-hidden="true" />
              <span>MCP · ACP · Headless Verifier</span>
            </span>
            <h1>
              <span className="ch-hero-mark" aria-hidden="true"><BrandMark site="creator" /></span>
              {t('Build and ship web games with AI.', '用 AI 智能体打造并发布网页游戏。')}
            </h1>
            <p className="ch-hero-sub">
              {t('Run agents in the Web Workbench or connect your own — auto-verified and live in one flow.', '在网页工作台编排智能体，或直连常用开发工具，自动验证并即刻上线。')}
            </p>
            <div className="ch-hero-act ts-enter-d1">
              <Button to="/console/workbench" variant="primary" size="lg">{t('Open Web Workbench', '打开网页工作台')} <em aria-hidden="true">→</em></Button>
              {user?.creator && <Button to="/console" size="lg">{t('Console', '控制台')}</Button>}
              <Button to="/docs" size="lg">{t('Docs', '文档')}</Button>
            </div>
            <div className="ts-enter-d2"><ToolMarks /></div>
          </div>

          <CreatorHeroStage />
        </div>
      </section>

      <div className="wrap">
        {user?.makes_games && <CreatorWorkspaceStrip />}

        {/* Taste Skill `counter-rolls` odometer ledger */}
        <CreatorProofStrip proof={proof} />
      </div>

      {/* Taste Skill `pinned-chapters` 2-screen sticky workflow walkthrough */}
      <CreatorWorkflowChapters mcpUrl={config.mcp_url} />

      {/* Inverted dark architectural band with pulsing cobalt pipeline diagram */}
      <section className="band-ink ink ch-band">
        <div className="wrap">
          <SectionHead title={t('How a game goes live', '游戏上线的过程')} to="/docs#connect" more={t('Setup guides', '配置指南')} />
          <CreatorPipelineDiagram />
        </div>
      </section>

      {/* Start building: 2 crisp sharp-radius cards */}
      <div className="wrap">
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
                <ToolMarks compact />
                <Code text={`claude mcp add --transport http game-creator ${config.mcp_url}`} />
                <Link to="/docs#connect" className="sh-all">{t('Setup guides', '配置指南')} <em aria-hidden="true">→</em></Link>
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Dusk-ground Creator Store showcase */}
      <section className="ch-dusk-band">
        <div className="wrap">
          <SectionHead title={t('Creator Store', '创作者商店')} to="/creator-store" more={t('All skills', '全部技能')} />
          {skillsLoading && !skillsData ? (
            <Skeleton className="ch-skills">
              {[0, 1, 2].map((i) => (
                <div key={i} className="skill-card surface">
                  <div className="thumb sk" />
                  <div className="skill-card-body"><SkT w={140} /><SkT w={90} /></div>
                </div>
              ))}
            </Skeleton>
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
        </div>
      </section>
    </div>
  );
}

/** Creator homepage outline while the app starts (never calls useApp). */
export const CreatorHomeSkeleton = () => (
  <Skeleton className="ch-page">
    <section className="ch-hero-band">
      <div className="wrap">
        <div className="ch-hero-centred">
          <SkT w={180} />
          <SkT w={480} />
          <SkT w={360} />
          <div className="ch-hero-act"><SkT w={180} /><SkT w={110} /></div>
        </div>
        <div className="ch-window-stage" style={{ minHeight: 360 }} />
      </div>
    </section>
  </Skeleton>
);

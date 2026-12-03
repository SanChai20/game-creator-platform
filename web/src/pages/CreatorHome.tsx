// Creator landing page (`creator.hearthcade.com`): quiet software hero + interactive prompt box + studio preview + stats + features + CTA.
import { useState, type ReactNode } from 'react';
import { Link, navigate, num, price, t, usd, useApp, useData } from '../lib';
import { Badge, Button, Code, Icon, keyStyle, type IconKind } from '../ui';
import { Skeleton, SkT } from '../ui/skeleton';
import type { StoreStats } from '../store';
import { SkillCard, type SkillEntry } from './CreatorStore';

interface HomeStatsData {
  stats: StoreStats;
  shelves?: Record<string, { slug: string; title: string; cover: string | null }[]>;
}

const PROMPT_CHIPS = [
  ['2d', () => '2D'],
  ['pixel', () => t('Pixel art', '像素风')],
  ['gamepad', () => t('Gamepad', '手柄')],
  ['multiplayer', () => t('Multiplayer', '多人')],
] as const;

/** Signed-in creator's quick studio strip right below the hero. */
function CreatorWorkspaceStrip() {
  const { data: ov, loading: ovLoading } = useData<any>('/console/overview?projects=0');
  const { data: proj, loading: projLoading } = useData<{ projects: any[] }>('/console/projects?sort=updated&page=1&per_page=4');
  const stats = ov?.stats || { total_games: 0, live_games: 0, total_plays: 0, total_minutes: 0 };
  const projects = proj?.projects || [];
  const wait = ovLoading && !ov;
  return (
    <section className="ap-panel" style={{ gap: 20 }}>
      <header>
        <h3>{t('Your studio', '你的工作区')}</h3>
        <span className="hc-spacer" />
        <Button to="/console" size="sm">{t('Open Console', '打开控制台')} →</Button>
      </header>
      <div className="ap-stats">
        <div className="hc-stat"><span className="k">{t('Games', '游戏')}</span><span className="v">{wait ? <SkT w={40} /> : stats.total_games}</span></div>
        <div className="hc-stat"><span className="k">{t('Plays', '游玩次数')}</span><span className="v">{wait ? <SkT w={80} /> : num(stats.total_plays)}</span></div>
        <div className="hc-stat"><span className="k">{t('Available', '可提现')}</span><span className="v">{wait ? <SkT w={80} /> : usd(ov?.balance?.available || 0)}</span></div>
      </div>
      <div className="hc-row wrap" style={{ gap: 8 }}>
        <span className="hc-small" style={{ marginRight: 4 }}>{t('Recent projects', '最近项目')}:</span>
        {projLoading && !proj ? <SkT w={180} />
          : projects.length ? projects.map((p) => (
            <Link key={p.id} to={`/console/p/${p.id}`} className="hc-chip">
              <span className="hc-dot" style={{ ['--key' as string]: p.status === 'live' ? 'var(--good)' : 'var(--text-3)' }} />
              {p.title}
            </Link>
          ))
          : <Link to="/console/workbench" className="hc-chip">{t('Open Web Workbench', '打开网页工作台')} →</Link>}
      </div>
    </section>
  );
}

export function CreatorHome() {
  const { config, user } = useApp(), s = config.settings;
  const keep = 100 - Number(s.platform_fee_percent ?? 10);
  const { data: homeData } = useData<HomeStatsData>('/home');
  const { data: skillsData, loading: skillsLoading } = useData<{ skills: SkillEntry[] }>('/creator-store?per_page=6&sort=popular');
  const [prompt, setPrompt] = useState('');
  const [tags, setTags] = useState<string[]>(['pixel']);

  const st = homeData?.stats;
  const skills = skillsData?.skills || [];
  const sampleGames = [
    ...(homeData?.shelves?.picks || []),
    ...(homeData?.shelves?.trending || []),
    ...(homeData?.shelves?.new || []),
  ].filter((g, idx, arr) => arr.findIndex((x) => x.slug === g.slug) === idx).slice(0, 6);

  const toggleTag = (k: string) => setTags((cur) => cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]);

  const startCreating = () => {
    const picked = PROMPT_CHIPS.filter(([k]) => tags.includes(k)).map(([, label]) => label()).join(', ');
    const full = [prompt.trim(), picked ? `(${picked})` : ''].filter(Boolean).join(' ');
    if (full) {
      try { sessionStorage.setItem('hc.wb.draft_prompt', full); } catch { /* ignore */ }
    }
    navigate('/console/workbench');
  };

  const features: [IconKind, string, string][] = [
    ['wand', t('Prompt to playable', '一句话到可玩'), t('Describe your gameplay in plain language; the Web Workbench or your own agent builds a playable web game.', '用自然语言描述玩法，网页工作台或你自己的智能体把它做成能玩的游戏。')],
    ['rocket', t('Instant publishing', '一键上架'), t('Store page, cover, and age rating in one place. Verified versions go live automatically with zero packaging.', '商店页、封面、年龄分级在一个地方填完，验证通过就上线，不用打包。')],
    ['coin', s.paid_games_enabled ? t('{pct}% creator share', '{pct}% 分成', { pct: keep }) : t('Free to build', '免费创作'), s.paid_games_enabled ? t('You keep {pct}% of every sale, including gifts, bundles, and limited-time sales.', '每笔销售你拿 {pct}%。礼物、捆绑包和限时特价都算在内。', { pct: keep }) : t('Build and preview with your agents for free; pay once only when you publish.', '免费使用智能体创作和预览，仅在发布时需要创作者许可。')],
    ['chart', t('Clear analytics', '看得懂的数据'), t('Play time, retention, and conversion compared by version so you know what each update changed.', '游玩时长、留存和转化，按版本对比，知道哪次更新有用。')],
    ['users', t('Team projects', '团队项目'), t('Invite artists, composers, and testers with branches, change requests, and role permissions.', '邀请美术、音乐和测试，通过分支、变更请求与角色权限安全协作。')],
    ['tag', t('Creator Store', '创作者商店'), t('Share or sell your build skills so other creators\' agents can learn from verified practices.', '把你的构建技能分享或出售给其他创作者。')],
  ];

  return (
    <div className="ap-land">
      {/* Centered Hero + Interactive Prompt Box */}
      <section className="ap-lhero">
        <Badge tone="accent">{t('Web Workbench · MCP · Headless Verifier', '网页工作台 · MCP · 自动验证')}</Badge>
        <h1>{t('Turn the game in your head into a playable link', '把你脑子里的游戏，变成能玩的链接')}</h1>
        <p>{t('Describe how it plays, watch it run in the browser, refine it with your agents, and publish straight to HearthCade players.', '描述玩法，看着它跑起来，改到满意，然后发布给 HearthCade 上的玩家。')}</p>

        <div className="ap-prompt">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            aria-label={t('Describe your game', '描述你的游戏')}
            placeholder={t('Example: A rooftop courier cat racing faster each block, slipping whenever rain falls…', '例如：一只猫在屋顶上送快递，越跑越快，被雨淋到会打滑……')}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); startCreating(); } }}
          />
          <div className="row">
            {PROMPT_CHIPS.map(([k, label]) => (
              <button
                key={k}
                type="button"
                className="hc-chip"
                aria-pressed={tags.includes(k)}
                onClick={() => toggleTag(k)}
              >
                {label()}
              </button>
            ))}
            <Button variant="primary" size="lg" onClick={startCreating}>
              <Icon kind="wand" />
              {t('Start creating', '开始创作')}
            </Button>
          </div>
        </div>

        <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
          {user?.creator && <Button to="/console" size="lg">{t('Open Console', '打开控制台')}</Button>}
          <Button to="/docs" variant="ghost" size="lg">{t('Read docs', '先看文档')}</Button>
        </div>
      </section>

      {/* Studio preview frame */}
      <div className="ap-shot" aria-hidden="true">
        <div className="chrome"><i /><i /><i /></div>
        <div className="body">
          <aside><span /><span /><span /><span /><span /></aside>
          <main>
            {sampleGames.length > 0 ? sampleGames.map((g) => (
              g.cover ? <img key={g.slug} src={g.cover} alt="" loading="lazy" />
                : <div key={g.slug} style={{ ...keyStyle(g.slug), background: 'var(--key)', borderRadius: 12, aspectRatio: '16 / 10' }} />
            )) : ['ashen', 'bloom', 'cairn', 'neon', 'tidal', 'echo'].map((seed) => (
              <div key={seed} style={{ ...keyStyle(seed), background: 'var(--key)', borderRadius: 12, aspectRatio: '16 / 10' }} />
            ))}
          </main>
        </div>
      </div>

      {/* Signed-in workspace strip */}
      {user?.makes_games && <CreatorWorkspaceStrip />}

      {/* Big numbers */}
      <section className="ap-bignums">
        <div>
          <b>{s.paid_games_enabled ? `${keep}%` : price(s.license_lifetime_cents)}</b>
          <span>{s.paid_games_enabled ? t('Creator revenue share', '创作者销售分成') : t('One-time lifetime license', '一次性终身许可')}</span>
        </div>
        <div>
          <b>{st && st.games > 0 ? num(st.games) : '1'}</b>
          <span>{st && st.games > 0 ? t('Games live', '款在线游戏') : t('Prompt to playable', '句话到可玩')}</span>
        </div>
        <div>
          <b>0</b>
          <span>{t('Human review queues', '人工审核排队')}</span>
        </div>
        <div>
          <b>0</b>
          <span>{t('Re-downloads — updates go live at once', '次重新下载，更新即时生效')}</span>
        </div>
      </section>

      {/* 6 feature tiles */}
      <section className="ap-feats">
        {features.map(([icon, title, desc]) => (
          <div key={title} className="ap-feat">
            <span className="ap-ic accent"><Icon kind={icon} /></span>
            <h3>{title}</h3>
            <p>{desc}</p>
          </div>
        ))}
      </section>

      {/* Connect your own agent */}
      <section className="ap-panel" style={{ gap: 18 }}>
        <header>
          <h3>{t('Connect your own agent', '直连你的智能体')}</h3>
          <span className="hc-spacer" />
          <Button to="/docs#connect" size="sm">{t('Setup guides', '配置指南')} →</Button>
        </header>
        <p>{t('Add HearthCade MCP to Claude, ChatGPT, Codex, or Cursor and ship straight from your existing tools.', '在 Claude、ChatGPT、Codex 或 Cursor 中直接接入 HearthCade MCP，用你顺手的工具直接发布。')}</p>
        <Code text={`claude mcp add --transport http game-creator ${config.mcp_url}`} />
      </section>

      {/* Creator Store showcase */}
      {(skills.length > 0 || skillsLoading) && (
        <section className="ap-sec">
          <header>
            <h2>{t('Creator Store', '创作者商店')}</h2>
            <span className="hc-spacer" />
            <Button to="/creator-store" size="sm">{t('All skills', '全部技能')} →</Button>
          </header>
          {skillsLoading && !skillsData ? (
            <Skeleton className="ap-cards">
              {[0, 1, 2].map((i) => <div key={i} className="ap-skill"><SkT w={160} /><SkT w="90%" /></div>)}
            </Skeleton>
          ) : (
            <div className="ap-cards">{skills.slice(0, 3).map((e) => <SkillCard key={e.game.id} e={e} />)}</div>
          )}
        </section>
      )}

      {/* Bottom CTA */}
      <section className="ap-cta">
        <h2>{t('Your first game can be live today', '第一款游戏，今天就能上线')}</h2>
        <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
          <Button size="lg" to={user?.creator ? '/console' : '/license'}>
            {user?.creator ? t('Open Console', '打开控制台') : t('Get a creator license', '获取创作者许可证')}
          </Button>
          <Button size="lg" variant="ghost" to="/docs">{t('Read docs', '先看文档')}</Button>
        </div>
      </section>
    </div>
  );
}

/** Creator homepage outline while the app starts (never calls useApp). */
export const CreatorHomeSkeleton = () => (
  <Skeleton className="ap-land">
    <section className="ap-lhero">
      <SkT w={200} />
      <SkT w="min(520px, 90%)" h={56} />
      <SkT w="min(400px, 80%)" />
      <div className="sk" style={{ width: 'min(760px, 100%)', height: 150, borderRadius: 'var(--r-2xl)' }} />
    </section>
    <div className="sk" style={{ width: '100%', height: 340, borderRadius: 'var(--r-2xl)' }} />
  </Skeleton>
);

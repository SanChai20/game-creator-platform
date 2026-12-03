// Taste Studio showcase components for Creator Home: official tool marks, live Workbench app-frame,
// full-bleed pulsing verification pipeline diagram, and capabilities marquee.
import { useEffect, useState, type ReactNode } from 'react';
import { Icon, type IconKind } from './ui/icons';
import { t } from './lib';

const TOOLS = [
  { name: 'Claude', src: '/icons/tools/claude.svg', role: 'MCP · Agents' },
  { name: 'OpenAI', src: '/icons/tools/openai.svg', role: 'Codex · ChatGPT' },
  { name: 'Cursor', src: '/icons/tools/cursor.svg', role: 'Local IDE' },
  { name: 'Three.js', src: '/icons/tools/threejs.svg', role: '3D WebGL' },
  { name: 'Workers', src: '/icons/tools/cloudflare-workers.svg', role: 'Edge Runtime' },
] as const;

export function ToolMarks({ compact }: { compact?: boolean }) {
  const list = compact ? TOOLS.slice(0, 3) : TOOLS;
  return (
    <div className="ch-tools-row" aria-label={t('Supported tools and runtimes', '支持的智能体与运行环境')}>
      {list.map((tool) => (
        <span key={tool.name} className="ic-tile">
          <img src={tool.src} alt="" width={18} height={18} loading="lazy" decoding="async" />
          <span>{tool.name}</span>
        </span>
      ))}
    </div>
  );
}

interface StudioStage {
  icon: IconKind;
  tab: string;
  title: string;
  desc: string;
  cmd: string;
  checks: string[];
}

export function CreatorStudioFrame() {
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(() =>
    typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );
  const [hover, setHover] = useState(false);

  const stages: StudioStage[] = [
    {
      icon: 'link',
      tab: t('Workbench', '工作台'),
      title: t('Open Web Workbench or connect MCP', '打开网页工作台或接入 MCP'),
      desc: t('Start in the browser or attach Claude, ChatGPT, and Cursor via MCP.', '在网页工作台发起创作，或通过 MCP 接入你的本地智能体。'),
      cmd: 'claude mcp add --transport http game-creator https://creator.hearthcade.com/mcp',
      checks: [t('Session ready', '会话就绪'), t('Branch isolated', '分支已隔离')],
    },
    {
      icon: 'code',
      tab: t('Build', '构建'),
      title: t('Build inside your game folder', '智能体在本地项目中协作开发'),
      desc: t('Agents write Three.js or Canvas 2D scenes, shaders, audio, and touch controls.', '协同生成 Three.js 或 Canvas 2D 场景、音效与触控适配。'),
      cmd: 'edit src/scene.ts · assets/cover.webp · game.json',
      checks: [t('TypeScript clean', '类型检查通过'), t('Safe areas ok', '安全区适配')],
    },
    {
      icon: 'shield',
      tab: t('Verify', '验证'),
      title: t('Auto-verified in a real browser', '真实浏览器自动试玩验证'),
      desc: t('Every build boots at desktop and phone viewports with 0 console errors.', '在桌面端与移动端视口自动试玩，确认零报错且帧率稳定。'),
      cmd: 'check: 1440x900 & 390x844 · 0 console errors · 60fps',
      checks: [t('Desktop passed', '桌面端通过'), t('Mobile passed', '移动端通过')],
    },
    {
      icon: 'ship',
      tab: t('Ship', '发布'),
      title: t('Ship live with instant rollback', '一键上架并支持随时回滚'),
      desc: t('Push straight to HearthCade Play and keep every prior version one click away.', '即刻发布至 HearthCade 游玩站，历史版本随时一键回滚。'),
      cmd: 'shipped: hearthcade.com/g/echo · version v12 (live)',
      checks: [t('Edge live', '边缘已上线'), t('Instant rollback', '支持回滚')],
    },
  ];

  useEffect(() => {
    if (paused || hover) return;
    const timer = window.setInterval(() => setIdx((i) => (i + 1) % stages.length), 3200);
    return () => window.clearInterval(timer);
  }, [paused, hover, stages.length]);

  const cur = stages[idx] || stages[0];

  return (
    <div
      className="ch-stage-frame"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setHover(false);
      }}
      aria-label={t('How a game goes live', '游戏上线的过程')}
    >
      <div className="ch-win">
        <div className="ch-win-bar">
          <span className="ch-win-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="ch-win-title">workbench · hearthcade.com/studio</span>
          <button
            type="button"
            className="ch-win-pause"
            onClick={() => setPaused((p) => !p)}
            aria-pressed={paused}
          >
            {paused ? t('Play', '继续') : t('Pause', '暂停')}
          </button>
        </div>

        <div className="ch-win-tabs" role="tablist" aria-label={t('Studio workflow', '创作发布流程')}>
          {stages.map((s, i) => (
            <button
              key={s.tab}
              type="button"
              role="tab"
              aria-selected={i === idx}
              className={'ch-win-tab' + (i === idx ? ' on' : '')}
              onClick={() => setIdx(i)}
            >
              <span>0{i + 1}</span>
              <span>{s.tab}</span>
            </button>
          ))}
        </div>

        <div className="ch-win-body" role="tabpanel">
          <div className="ch-win-step">
            <span className="ch-win-ico" aria-hidden="true"><Icon kind={cur.icon} /></span>
            <div>
              <b>{cur.title}</b>
              <small>{cur.desc}</small>
            </div>
          </div>
          <div className="ch-win-cmd"><code>{cur.cmd}</code></div>
          <div className="ch-win-checks">
            {cur.checks.map((c) => <span key={c}>✓ {c}</span>)}
          </div>
        </div>
      </div>

      <div className="ch-stage-float">
        <i aria-hidden="true" />
        <span>{t('Auto-verified in headless Chromium', '真实无头浏览器自动试玩验收')}</span>
      </div>
    </div>
  );
}

interface DiagramProps {
  proof: { label: string; value: ReactNode; after?: boolean }[];
}

const WIRES = [
  { d: 'M 255 58 C 315 58, 325 148, 385 152', delay: '' },
  { d: 'M 255 160 C 315 160, 325 160, 385 160', delay: 'd1' },
  { d: 'M 255 262 C 315 262, 325 172, 385 168', delay: 'd2' },
  { d: 'M 575 152 C 635 148, 645 58, 705 58', delay: 'd1' },
  { d: 'M 575 160 C 635 160, 645 160, 705 160', delay: 'd2' },
  { d: 'M 575 168 C 635 172, 645 262, 705 262', delay: '' },
];

export function CreatorPipelineDiagram({ proof }: DiagramProps) {
  const [paused, setPaused] = useState(() =>
    typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );

  return (
    <>
      <div className="dg-card">
        <div className="dg-head">
          <div>
            <b>{t('One pipeline from prompt to playable edge build', '从一句话构想到边缘实时可玩的全链路流水线')}</b>
            <span>{t('Every agent push triggers sandbox build, real browser smoke test, and zero-downtime edge deploy.', '每次智能体提交自动触发沙盒构建、真实浏览器冒烟验收与零停机边缘上线。')}</span>
          </div>
          <button
            type="button"
            className="dg-pause"
            onClick={() => setPaused((p) => !p)}
            aria-pressed={paused}
          >
            {paused ? t('Play flow', '播放动画') : t('Pause flow', '暂停动画')}
          </button>
        </div>

        <div className="dg-stage">
          <svg className="dg-svg" viewBox="0 0 960 320" preserveAspectRatio="none" aria-hidden="true">
            {WIRES.map((w) => <path key={'w' + w.d} className="dg-wire" d={w.d} />)}
            {WIRES.map((w) => (
              <path
                key={'p' + w.d}
                className={'dg-pulse' + (w.delay ? ' ' + w.delay : '') + (paused ? ' paused' : '')}
                d={w.d}
              />
            ))}
          </svg>

          <div className="dg-col">
            {TOOLS.slice(0, 3).map((tool) => (
              <div key={tool.name} className="dg-node">
                <span className="ic-tile">
                  <img src={tool.src} alt="" width={16} height={16} loading="lazy" decoding="async" />
                </span>
                <div>
                  <div>{tool.name}</div>
                  <small>{tool.role}</small>
                </div>
              </div>
            ))}
          </div>

          <div className="dg-core">
            <Icon kind="shield" />
            <b>HearthCade Core</b>
            <span>MCP · Headless Verifier</span>
          </div>

          <div className="dg-col">
            <div className="dg-node">
              <span className="ch-ico" aria-hidden="true"><Icon kind="shield" /></span>
              <div>
                <div>{t('Browser Verified', '浏览器实测通过')}</div>
                <small>0 console errors · 60fps</small>
              </div>
            </div>
            <div className="dg-node">
              <span className="ch-ico" aria-hidden="true"><Icon kind="ship" /></span>
              <div>
                <div>{t('Instant Edge Play', '全球边缘即点即玩')}</div>
                <small>hearthcade.com/g/...</small>
              </div>
            </div>
            <div className="dg-node">
              <span className="ch-ico" aria-hidden="true"><Icon kind="spark" /></span>
              <div>
                <div>{t('Creator Store', '创作者商店分发')}</div>
                <small>SKILL.md · Revenue Share</small>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="dg-proof">
        {proof.map((p) => (
          <div key={p.label} className={'ch-fig' + (p.after ? ' after' : '')}>
            <span>{p.label}</span>
            <b className="num">{p.value}</b>
          </div>
        ))}
      </div>
    </>
  );
}

export function CapabilitiesMarquee() {
  const [paused, setPaused] = useState(() =>
    typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );

  const items = [
    'Three.js',
    'Canvas 2D',
    'WebGL 2',
    'WebAudio',
    t('Multiplayer Rooms', '联机房间'),
    t('Cloud Saves', '云端存档'),
    t('Achievements', '游戏成就'),
    t('Touch Safe Areas', '移动端安全区'),
    'MCP · ACP',
    t('Instant Rollback', '即时回滚'),
    t('Playtest Insights', '试玩热力数据'),
  ];

  return (
    <div className={'ts-marquee' + (paused ? ' paused' : '')} aria-label={t('Built-in game runtime capabilities', '内置游戏运行时能力')}>
      <div className="ts-marquee-track">
        <div className="ts-marquee-rail">
          {items.map((item) => <span key={item} className="ts-marquee-item">{item}</span>)}
          {items.map((item) => <span key={'dup-' + item} className="ts-marquee-item dup" aria-hidden="true">{item}</span>)}
        </div>
      </div>
      <button
        type="button"
        className="ts-marquee-btn"
        onClick={() => setPaused((p) => !p)}
        aria-pressed={paused}
      >
        {paused ? t('Play', '继续') : t('Pause', '暂停')}
      </button>
    </div>
  );
}

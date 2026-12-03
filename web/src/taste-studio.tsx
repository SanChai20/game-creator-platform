// Taste Skill visual modules for `creator.hearthcade.com`:
// - `CreatorHeroStage`: 1280px `painterly-landscape` lit studio frame holding the live Workbench preview window
// - `CreatorProofStrip`: `counter-rolls` odometer digit-strip proof ledger
// - `CreatorWorkflowChapters`: `pinned-chapters` 2-screen sticky scroll workflow walkthrough
// - `CreatorPipelineDiagram`: dark architectural band with pulsing cobalt SVG traces
// - `ToolMarks`: crisp full-color official agent/runtime icons
import { useEffect, useState } from 'react';
import { Icon, type IconKind } from './ui/icons';
import { OdometerValue, PainterlyCanvas, PinnedChapters, type ChapterStep } from './taste-fx';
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
          <img src={tool.src} alt="" width={16} height={16} loading="lazy" decoding="async" />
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

export function CreatorHeroStage() {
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
    const timer = window.setInterval(() => setIdx((i) => (i + 1) % stages.length), 3600);
    return () => window.clearInterval(timer);
  }, [paused, hover, stages.length]);

  const cur = stages[idx] || stages[0];

  return (
    <div
      className="ch-window-stage"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setHover(false);
      }}
      aria-label={t('How a game goes live', '游戏上线的过程')}
    >
      <PainterlyCanvas />
      <div className="ch-win">
        <div className="ch-win-bar">
          <span className="ch-win-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="ch-win-title">workbench · creator.hearthcade.com</span>
          <button
            type="button"
            className="ch-win-pause"
            onClick={() => setPaused((p) => !p)}
            aria-pressed={paused}
          >
            {paused ? t('Play', '继续') : t('Pause', '暂停')}
          </button>
        </div>

        <div className="ch-win-grid">
          <div className="ch-win-side" role="tablist" aria-label={t('Studio workflow', '创作发布流程')}>
            <span className="ch-win-side-h">{t('Studio workflow', '创作发布流程')}</span>
            {stages.map((s, i) => (
              <button
                key={s.tab}
                type="button"
                role="tab"
                aria-selected={i === idx}
                className={'ch-win-tab' + (i === idx ? ' on' : '')}
                onClick={() => setIdx(i)}
              >
                <span>{s.tab}</span>
                <small>0{i + 1}</small>
              </button>
            ))}
          </div>

          <div className="ch-win-main" role="tabpanel">
            <div className="ch-win-step">
              <span className="ch-win-ico" aria-hidden="true"><Icon kind={cur.icon} /></span>
              <div>
                <b>{cur.title}</b>
                <small>{cur.desc}</small>
              </div>
            </div>
            <div className="ch-win-cmd">
              <code><b>$</b> {cur.cmd}</code>
            </div>
            <div className="ch-win-checks">
              {cur.checks.map((c) => <span key={c}>✓ {c}</span>)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Taste Skill `counter-rolls` moment: vertical digit-strip odometer for Creator proof metrics. */
export function CreatorProofStrip({
  proof,
}: {
  proof: { label: string; value: string; after?: boolean }[];
}) {
  return (
    <section className="ch-proof-band" aria-label={t('Studio workflow', '创作发布流程')}>
      {proof.map((p) => (
        <div key={p.label} className={'ch-proof-cell' + (p.after ? ' after' : '')}>
          <b className="num"><OdometerValue value={p.value} /></b>
          <span>{p.label}</span>
        </div>
      ))}
    </section>
  );
}

/** Taste Skill `pinned-chapters` moment: sticky 2-screen narrative walkthrough of the studio loop. */
export function CreatorWorkflowChapters({ mcpUrl }: { mcpUrl: string }) {
  const steps: ChapterStep[] = [
    {
      code: '01',
      title: t('Open Web Workbench or connect MCP', '打开网页工作台或接入 MCP'),
      body: t('Start in the browser or attach Claude, ChatGPT, and Cursor via MCP.', '在网页工作台发起创作，或通过 MCP 接入你的本地智能体。'),
      visual: (
        <div className="ch-chapter-stage">
          <div className="ch-cap-bar">
            <span>mcp.config.json</span>
            <span className="ch-cap-tag">HTTP · OAuth PKCE</span>
          </div>
          <div className="ch-cap-body">
            <div className="ch-cap-lines">
              <div className="hi">$ claude mcp add --transport http game-creator {mcpUrl}</div>
              <div className="ok">✓ OAuth handshake verified · scopes: project:write, preview:deploy</div>
              <div>→ tools registered: deploy_preview, run_verify, publish_release</div>
            </div>
            <div className="ch-cap-kv">
              <div><small>Transport</small><b>Streamable HTTP</b></div>
              <div><small>Workspace</small><b>Isolated Branch</b></div>
            </div>
          </div>
        </div>
      ),
    },
    {
      code: '02',
      title: t('Build inside your game folder', '智能体在本地项目中协作开发'),
      body: t('Agents write Three.js or Canvas 2D scenes, shaders, audio, and touch controls.', '协同生成 Three.js 或 Canvas 2D 场景、音效与触控适配。'),
      visual: (
        <div className="ch-chapter-stage">
          <div className="ch-cap-bar">
            <span>src/scene.ts</span>
            <span className="ch-cap-tag">Three.js · WebAudio</span>
          </div>
          <div className="ch-cap-body">
            <div className="ch-cap-lines">
              <div>+ GCP.setDisplay(&#123; orientation: &apos;both&apos;, edgeToEdge: true &#125;)</div>
              <div>+ GCP.progress(0.85) // assets + audio graph decoded</div>
              <div className="ok">✓ GCP.ready() · safe-area insets bound · 60fps loop active</div>
            </div>
            <div className="ch-cap-kv">
              <div><small>Runtime</small><b>WebGL 2 / Canvas</b></div>
              <div><small>Controls</small><b>Keyboard + Touch</b></div>
            </div>
          </div>
        </div>
      ),
    },
    {
      code: '03',
      title: t('Auto-verified in a real browser', '真实浏览器自动试玩验证'),
      body: t('Every build boots at desktop and phone viewports with 0 console errors.', '在桌面端与移动端视口自动试玩，确认零报错且帧率稳定。'),
      visual: (
        <div className="ch-chapter-stage">
          <div className="ch-cap-bar">
            <span>verifier · headless-chromium</span>
            <span className="ch-cap-tag">PASS · 0 ERRORS</span>
          </div>
          <div className="ch-cap-body">
            <div className="ch-cap-lines">
              <div className="ok">✓ Desktop 1440×900 · first frame 410ms · 0 console errors</div>
              <div className="ok">✓ Mobile 390×844 · notch safe zones clear · touch input live</div>
              <div className="hi">→ screenshots attached to release candidate v12</div>
            </div>
            <div className="ch-cap-kv">
              <div><small>Viewports</small><b>Desktop + Mobile</b></div>
              <div><small>Console</small><b>0 Errors</b></div>
            </div>
          </div>
        </div>
      ),
    },
    {
      code: '04',
      title: t('Ship live with instant rollback', '一键上架并支持随时回滚'),
      body: t('Push straight to HearthCade Play and keep every prior version one click away.', '即刻发布至 HearthCade 游玩站，历史版本随时一键回滚。'),
      visual: (
        <div className="ch-chapter-stage">
          <div className="ch-cap-bar">
            <span>release · edge-deploy</span>
            <span className="ch-cap-tag">LIVE · GLOBAL</span>
          </div>
          <div className="ch-cap-body">
            <div className="ch-cap-lines">
              <div className="hi">→ bundle hashed &amp; uploaded to Cloudflare edge</div>
              <div className="ok">✓ hearthcade.com/g/echo · version v12 active</div>
              <div>↺ previous builds v11, v10 pinned for instant rollback</div>
            </div>
            <div className="ch-cap-kv">
              <div><small>Review Queue</small><b>Zero Wait</b></div>
              <div><small>Rollback</small><b>One Click</b></div>
            </div>
          </div>
        </div>
      ),
    },
  ];

  return (
    <PinnedChapters
      heading={t('Studio workflow', '创作发布流程')}
      lead={t('Every agent push triggers sandbox build, real browser smoke test, and zero-downtime edge deploy.', '每次智能体提交自动触发沙盒构建、真实浏览器冒烟验收与零停机边缘上线。')}
      steps={steps}
    />
  );
}

const WIRES = [
  { d: 'M 255 58 C 315 58, 325 148, 385 152', delay: '' },
  { d: 'M 255 160 C 315 160, 325 160, 385 160', delay: 'd1' },
  { d: 'M 255 262 C 315 262, 325 172, 385 168', delay: 'd2' },
  { d: 'M 575 152 C 635 148, 645 58, 705 58', delay: 'd1' },
  { d: 'M 575 160 C 635 160, 645 160, 705 160', delay: 'd2' },
  { d: 'M 575 168 C 635 172, 645 262, 705 262', delay: '' },
];

export function CreatorPipelineDiagram() {
  const [paused, setPaused] = useState(() =>
    typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );

  return (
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
  );
}

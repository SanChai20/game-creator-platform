import { Skeleton, SkBtn, SkLines, SkT, SkText } from '../ui/skeleton';
import { useState } from 'react';
import { t, gbp, useApp } from '../lib';
import { Badge, Button, Code, Icon, Segmented, Steps, Ticks } from '../ui';
import BRIDGE_PKG from '../../../acp-bridge/package.json';
import { gameCommission, releaseTerms } from '../license-terms';
import { guessOs, startCommand, type StartOs } from '../workbench/start-command';

/** The command that starts the workbench's bridge with an agent (src/acp.ts bridgeCommand says the same). */
export function acpCommand(origin: string, agent = 'claude-acp', custom?: string, name?: string) {
  const base = `npx -y ${origin}/acp/hearthcade-acp-${BRIDGE_PKG.version}.tgz`, server = origin === 'https://hearthcade.com' ? '' : ` --server ${origin}`;
  const label = name && name.trim() ? ` --name "${name.trim().replace(/["\\$`]/g, '')}"` : '';
  return custom !== undefined ? `${base}${server}${label} -- ${custom}` : `${base} ${agent}${server}`;
}

const OS_KEY = 'wb.os';
/** The start command with a tab per system, the right one picked, and what it does. */
export function StartCommand({ origin, custom, name, compact, accountEmail }: { origin: string; custom?: string; name?: string; compact?: boolean; accountEmail?: string }) {
  const [os, setOs] = useState<StartOs>(() => { try { const v = localStorage.getItem(OS_KEY); if (v === 'mac' || v === 'windows' || v === 'linux') return v; } catch { /* private */ } return guessOs(); });
  const pick = (v: StartOs) => { setOs(v); try { localStorage.setItem(OS_KEY, v); } catch { /* private */ } };
  const script = `${origin}/acp/start.${os === 'windows' ? 'ps1' : 'sh'}`, cmd = startCommand(origin, os, custom, name);
  if (compact) {
    const hint = os === 'windows'
      ? t('Run in PowerShell (not cmd) inside your game folder. Keep it open while working; press Ctrl+C to stop.', '在游戏目录的 PowerShell（非 cmd）中运行。工作期间保持开启，按 Ctrl+C 停止。')
      : os === 'mac'
        ? t('Run in Terminal inside your game folder. Keep it open while working; press Ctrl+C to stop.', '在游戏目录的终端中运行。工作期间保持开启，按 Ctrl+C 停止。')
        : t('Run in a terminal inside your game folder. Keep it open while working; press Ctrl+C to stop.', '在游戏目录的终端中运行。工作期间保持开启，按 Ctrl+C 停止。');
    const rePairCmd = os === 'windows'
      ? `$env:HEARTHCADE_NEW='1'; irm ${origin}/acp/start.ps1 | iex`
      : `curl -fsSL ${origin}/acp/start.sh | HEARTHCADE_NEW=1 sh`;
    return (
      <div className="stack wb-startcmd compact">
        <div className="wb-cmd-bar">
          <Segmented<StartOs> label={t('Your computer', '你的电脑')} value={os} onChange={pick} options={[['mac', 'macOS'], ['windows', 'Windows'], ['linux', 'Linux']]} />
          <a className="wb-cmd-src" href={script} target="_blank" rel="noreferrer">{t('Inspect script', '查看脚本')}</a>
        </div>
        <Code text={cmd} />
        <p className="wb-cmd-foot">{hint}</p>
        {os === 'linux' && <p className="wb-cmd-foot">{t('No curl on this computer? Use wget instead:', '这台电脑没有 curl？改用 wget：')} <code className="wb-alt">{cmd.replace(/^curl -fsSL (\S+) \|/, 'wget -qO- $1 |')}</code></p>}
        {accountEmail && (
          <details className="wb-idle-tip">
            <summary>{t('Terminal says Connected, but nothing shows up here?', '终端已显示 Connected，但这里没有更新？')}</summary>
            <div className="wb-idle-tip-b">
              <p>{t('This page is signed in as {email}. Make sure the terminal shows the same account, or run this to re-pair this computer to your current account:', '当前网页登录账号为 {email}。请确认终端显示的 account 与此一致；如需重新配对到当前账号，运行：', { email: accountEmail })}</p>
              <Code text={rePairCmd} />
            </div>
          </details>
        )}
      </div>
    );
  }
  // which window the command goes in, how to open it in the game's folder, and the one mistake each system invites
  const how = os === 'windows' ? {
    open: t('Open PowerShell in your game\'s folder', '在你的游戏文件夹中打开 PowerShell'),
    where: t('In File Explorer, open the folder. On Windows 11, right-click an empty spot and choose Open in Terminal. On Windows 10, type powershell in the address bar and press Enter.', '在文件资源管理器中打开该文件夹。Windows 11：在空白处右键，选择“在终端中打开”。Windows 10：在地址栏输入 powershell 并回车。'),
    note: t('This is a PowerShell command, not one for Command Prompt (cmd). If you see "irm is not recognized", type powershell, press Enter, and paste it again.', '这是 PowerShell 命令，不能在命令提示符（cmd）中运行。如果看到“无法将 irm 识别为…”，请输入 powershell 并回车，然后再次粘贴。'),
  } : os === 'mac' ? {
    open: t('Open Terminal in your game\'s folder', '在你的游戏文件夹中打开终端'),
    where: t('In Finder, right-click the folder and choose Services, then New Terminal at Folder. Or open Terminal (Applications, then Utilities), type cd and a space, drag the folder into the window and press Return.', '在访达中右键点按该文件夹，选择“服务”→“新建位于文件夹位置的终端窗口”。或者打开“终端”（应用程序 → 实用工具），输入 cd 和一个空格，把文件夹拖进窗口后按回车。'),
    note: t('It works in the shell Terminal opens (zsh or bash). curl and tar come with macOS.', '在终端默认的 shell（zsh 或 bash）中即可运行。curl 和 tar 是 macOS 自带的。'),
  } : {
    open: t('Open a terminal in your game\'s folder', '在你的游戏文件夹中打开终端'),
    where: t('In your file manager, right-click the folder and choose Open in Terminal. Or open a terminal and cd into the folder.', '在文件管理器中右键点击该文件夹，选择“在终端中打开”。或者打开终端，用 cd 进入该文件夹。'),
    note: t('Any shell works (bash, zsh, fish). It uses curl or wget, tar and sha256sum, which most systems have.', '任何 shell 都可以（bash、zsh、fish）。它会用到 curl 或 wget、tar 和 sha256sum，大多数系统都自带。'),
  };
  return (
    <div className="stack s wb-startcmd">
      <p className="wb-ws-note surface-sub"><b>{t('The folder you run it in becomes the workspace.', '运行命令时所在的文件夹就是工作区。')}</b> {t('Every agent you start from this page works in that folder, with the files in it, and nowhere else.', '你从这个页面启动的每个智能体都会在这个文件夹中、使用其中的文件工作，不会去别处。')}</p>
      <Segmented<StartOs> label={t('Your computer', '你的电脑')} value={os} onChange={pick} options={[['mac', 'macOS'], ['windows', 'Windows'], ['linux', 'Linux']]} />
      <ol className="wb-run">
        <li>
          <b>{how.open}</b>
          <span>{how.where}</span>
        </li>
        <li>
          <b>{t('Paste this command and press Enter', '粘贴这行命令并按回车')}</b>
          <Code text={cmd} />
          <span>{how.note}</span>
          {os === 'linux' && <span>{t('No curl on this computer? Use wget instead:', '这台电脑没有 curl？改用 wget：')} <code className="wb-alt">{cmd.replace(/^curl -fsSL (\S+) \|/, 'wget -qO- $1 |')}</code></span>}
          <span>{t('Nothing to install first: it sets up what it needs in your home folder and checks every download.', '无需事先安装任何东西：它会把所需内容放在你的用户目录中，并校验每个下载文件。')}{' '}
            <a href={script} target="_blank" rel="noreferrer">{t('See exactly what it runs', '查看它具体运行的内容')}</a></span>
        </li>
        <li>
          <b>{t('Keep that window open while you work', '工作时保持这个窗口打开')}</b>
          <span>{t('Your agents run in it. Press Ctrl+C there to stop them all.', '你的智能体在其中运行。在那里按 Ctrl+C 可全部停止。')}</span>
        </li>
      </ol>
    </div>
  );
}

type Way = 'mcp' | 'acp';
/** The words for the two ways, shared by the console, the docs, the creators page and the workbench. */
export const WAY_TEXT = {
  bench: {
    title: () => t('Work in the workbench', '在工作台中创作'),
    sub: () => t('Run Claude, Codex and others as a team.', '让 Claude、Codex 等智能体组队协作。'),
  },
  own: {
    title: () => t('Use your own agent', '用你自己的智能体'),
    sub: () => t('Connect Claude, ChatGPT or Cursor once.', '连接一次 Claude、ChatGPT 或 Cursor。'),
  },
  team: () => t('One agent leads and hands out tasks. You approve their work and can step in any time.', '一个智能体主导并分派任务，你来审批，随时可以介入。'),
  both: () => t('Both use the same games and tools. Switch any time.', '两种方式共享游戏和工具，随时可以切换。'),
};
const WAY_KEY = 'gcp.way';
/** The two ways to work with an agent, side by side: the creator picks one. The workbench (ACP underneath) brings their
    agents into HearthCade, where our own orchestration runs them as a team; it is the one we recommend. The other (MCP
    underneath) brings HearthCade's tools into the agent they already use. Neither protocol name is shown to creators. */
const AGENT_TABS = (): [string, string][] => [
  ['claude-code', 'Claude Code'],
  ['claude', 'Claude'],
  ['chatgpt', 'ChatGPT'],
  ['codex', 'Codex'],
  ['cursor', 'Cursor'],
  ['opencode', 'OpenCode'],
  ['headless', t('No browser', '无浏览器')],
  ['other', t('Any other agent', '其他智能体')],
];

function ConnectAgentSkeleton() {
  return (
    <div className="stack l" aria-hidden="true">
      <Segmented wrap label={t('Agent', '智能体')} options={AGENT_TABS()} value="claude-code" onChange={() => {}} />
      <div className="code ink"><span><SkT w="78%" /></span></div>
      <Steps items={[<SkT key="1" w="48%" />, <SkLines key="2" lines={2} w="92%" last="64%" />]} />
      <p className="dim fs-sm">{t('No API keys. Access is granted through sign-in, expires by itself, and can be revoked from your console at any time.', '无需任何 API 密钥。访问权限通过登录授予，会自动过期，并可随时在控制台撤销。')}</p>
    </div>
  );
}

/** The two ways to work with an agent. `pending`: drawn in a skeleton before the app has its settings, so the MCP
 *  instructions (which need them) are an outline. */
export function ConnectChoice({ initial, pending }: { initial?: Way; pending?: boolean }) {
  const [way, setWay] = useState<Way>(() => { if (initial) return initial; try { return (localStorage.getItem(WAY_KEY) as Way) || 'acp'; } catch { return 'acp'; } });
  const pick = (w: Way) => { setWay(w); try { localStorage.setItem(WAY_KEY, w); } catch { /* private mode */ } };
  const ways: [Way, string | null, string, string][] = [
    ['acp', t('Recommended', '推荐'), WAY_TEXT.bench.title(), WAY_TEXT.bench.sub()],
    ['mcp', null, WAY_TEXT.own.title(), WAY_TEXT.own.sub()],
  ];
  return (
    <div className="stack l">
      <div className="way-pick" role="radiogroup" aria-label={t('How you work with your agent', '你与智能体协作的方式')}>
        {ways.map(([k, tag, title, sub]) => (
          <button key={k} type="button" role="radio" aria-checked={way === k} className={way === k ? 'on' : ''} onClick={() => pick(k)}>
            {/* the tag sits on the title's line, so tagged and untagged cards keep the same height */}
            <span className="way-head"><b>{title}</b>{tag && <span className="way-tag">{tag}</span>}</span><span>{sub}</span>
          </button>
        ))}
      </div>
      <p className="dim fs-sm">{WAY_TEXT.both()}</p>
      {way === 'mcp' ? (pending ? <ConnectAgentSkeleton /> : <ConnectAgent />) : (
        <div className="stack">
          <p className="mute fs-sm">{WAY_TEXT.team()}</p>
          <div className="row wrapx"><Button variant="primary" size="sm" to="/console/workbench">{t('Open the workbench', '打开工作台')} <em aria-hidden="true">→</em></Button></div>
        </div>
      )}
    </div>
  );
}


/** How to add the MCP server in each agent. The server uses OAuth, so no key is ever pasted anywhere. */
export function ConnectAgent() {
  const { config } = useApp(), url = config.mcp_url, [tab, setTab] = useState('claude-code');
  const clients: Record<string, { name: string; steps: string[]; code?: string }> = {
    'claude-code': { name: 'Claude Code', code: `claude mcp add --transport http game-creator ${url}`, steps: [t('Run this in your terminal.', '在终端运行这条命令。'), t('Start Claude Code, type /mcp, choose game-creator and sign in from the browser window that opens.', '启动 Claude Code，输入 /mcp，选择 game-creator，并在弹出的浏览器窗口中登录。')] },
    claude: { name: 'Claude', code: url, steps: [t('Open Settings, then Connectors, then "Add custom connector".', '打开 设置 → 连接器 → “添加自定义连接器”。'), t('Paste this address, then choose Connect and sign in.', '粘贴此地址，点击连接并登录。')] },
    chatgpt: { name: 'ChatGPT', code: url, steps: [t('Open Settings, then Apps & Connectors, and turn on Developer mode under Advanced.', '打开 设置 → 应用与连接器，在高级设置中开启开发者模式。'), t('Choose Create, paste this address as the MCP server URL, pick OAuth and sign in.', '点击创建，将此地址填入 MCP 服务器 URL，选择 OAuth 并登录。')] },
    codex: { name: 'Codex', code: `codex mcp add game-creator --url ${url}\ncodex mcp login game-creator`, steps: [t('Run these two commands. The second opens a browser window to sign in.', '依次运行这两条命令，第二条会打开浏览器进行登录。')] },
    cursor: { name: 'Cursor', code: `{\n  "mcpServers": {\n    "game-creator": { "url": "${url}" }\n  }\n}`, steps: [t('Add this to ~/.cursor/mcp.json (or .cursor/mcp.json in a project).', '将其加入 ~/.cursor/mcp.json（或项目内的 .cursor/mcp.json）。'), t('Open Cursor Settings, then MCP, and choose "Needs login" next to game-creator.', '打开 Cursor 设置 → MCP，在 game-creator 旁点击“需要登录”。')] },
    opencode: { name: 'OpenCode', code: `{\n  "mcp": {\n    "game-creator": { "type": "remote", "url": "${url}", "enabled": true }\n  }\n}`, steps: [t('Add this to opencode.json.', '将其加入 opencode.json。'), t('Run "opencode mcp auth game-creator" and sign in.', '运行 “opencode mcp auth game-creator” 并登录。')] },
    headless: { name: t('No browser', '无浏览器'), code: `curl -s -X POST ${config.origin}/oauth/device -d client_name=my-agent`, steps: [
      t('For agents in a sandbox, on a server or in CI that cannot open a sign-in window. The agent runs this and receives a short code and a link.', '适用于运行在沙箱、服务器或 CI 中、无法打开登录窗口的智能体。智能体执行此请求后会得到一个短验证码和一个链接。'),
      t('It shows you the link. Open it in any browser, sign in and choose Allow.', '智能体会把链接显示给你。在任意浏览器中打开，登录并选择允许。'),
      t('Meanwhile the agent asks the token endpoint every 5 seconds and receives an access token that expires. The response to the first request spells out each step, so you can simply tell your agent: "connect to {url}".', '与此同时，智能体每 5 秒向令牌端点询问一次，随后获得会过期的访问令牌。第一次请求的响应会写明每一步，所以你只需对智能体说：“连接 {url}”。', { url }),
    ] },
    other: { name: t('Any other agent', '其他智能体'), code: url, steps: [t('Add a remote MCP server (Streamable HTTP) with this address. The agent discovers the OAuth sign-in by itself.', '添加一个远程 MCP 服务器（Streamable HTTP）并填入此地址，智能体会自动发现 OAuth 登录流程。')] },
  };
  const c = clients[tab];
  return (
    <div className="stack l">
      <Segmented wrap label={t('Agent', '智能体')} options={Object.entries(clients).map(([k, v]) => [k, v.name] as [string, string])} value={tab} onChange={setTab} />
      {c.code && <Code text={c.code} />}
      <Steps items={c.steps} />
      <p className="dim fs-sm">{t('No API keys. Access is granted through sign-in, expires by itself, and can be revoked from your console at any time.', '无需任何 API 密钥。访问权限通过登录授予，会自动过期，并可随时在控制台撤销。')}</p>
    </div>
  );
}

export const starterPrompt = () => t(
  'Use the HearthCade tools. Call get_started first. Then make me a small web game about a lighthouse keeper catching falling stars, deploy a preview, fix whatever verification reports, and show me the preview before publishing.',
  '使用 HearthCade 工具。先调用 get_started，然后帮我做一款网页小游戏：灯塔守护者接住坠落的星星。部署预览，修复验证报告中的所有问题，发布前先让我看看预览。');

function formatTerm(days: number) {
  const years = days / 365;
  if (Number.isInteger(years)) return years === 1 ? t('1 year', '1 年') : t('{n} years', '{n} 年', { n: years });
  return days === 1 ? t('1 day', '1 天') : t('{n} days', '{n} 天', { n: days });
}

const PILLARS = () => [
  {
    icon: 'bolt' as const,
    title: t('Idea to playable, effortlessly', '想法轻松变可玩游戏'),
    text: t(
      'Build with your AI agent in the Workbench, connect Claude, ChatGPT or Cursor, or upload a web export via CLI. Go from a rough concept to a playable browser link in minutes.',
      '在工作台中与 AI 协作、连接你常用的智能体，或用命令行上传引擎网页导出包，几分钟就能把灵感变成可试玩的浏览器链接。',
    ),
  },
  {
    icon: 'refresh' as const,
    title: t('Made for rapid iteration', '为快速迭代而生'),
    text: t(
      'Skip heavyweight setup, native packaging, and store approval delays. Every version gets a separate preview, automated real-browser verification, and one-second rollback so you can refine nonstop.',
      '告别重度工程配置、多端打包与漫长人工审核。每个版本都自带独立预览、真实浏览器自动检测和秒级回滚，让你把精力全放在打磨玩法上。',
    ),
  },
  {
    icon: 'globe' as const,
    title: t('Lightweight to start, ready to share', '轻量起步，能力齐全'),
    text: t(
      'Cloud hosting, cloud saves, leaderboards, multiplayer rooms, and six-language store pages are built in. Publish free or paid games as an individual creator — solo or with invited collaborators.',
      '托管、云存档、排行榜、多人房间与六国语言商店页开箱即用。个人创作者可单人或邀请协作成员共同开发，免费发布或直接定价销售。',
    ),
  },
];

/** Public Creator landing page (creator.hearthcade.com/ for visitors and /create for everyone). */
export function Creators() {
  const { config, user } = useApp(), s = config.settings;
  const termCents = Number(s.license_term_cents) || 0;
  const lifeCents = Number(s.license_lifetime_cents) || 0;
  const termDays = Math.max(1, Number(s.license_term_days) || 365);
  const canConsole = !!user && (!!user.creator || !!user.team);
  const primaryTo = !user ? '/signup?next=%2Fconsole' : canConsole ? '/console' : '/license';
  const primaryLabel = !user
    ? t('Start creating', '开始创作')
    : canConsole
      ? t('Open your console', '打开控制台')
      : t('Get a creator license', '获取创作者许可');

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div className="hc-col" style={{ gap: 10 }}>
          <div><Badge tone="accent">{t('For individual creators', '面向个人创作者')}</Badge></div>
          <h1>{t('Turn ideas into playable web games, fast.', '让想法轻松落地，快速做出可玩游戏。')}</h1>
          <p>{t(
            'A lightweight web game publishing platform for individual creators (solo or collaborating on a project). Skip heavyweight setups and long approval queues — test ideas effortlessly, ship playable browser builds in minutes, and iterate on every release.',
            '面向个人创作者（单人或邀请协作成员）的轻量级网页游戏发布平台。告别重度工程配置与漫长审核排队——轻松验证创意、几分钟产出可玩版本，并持续高频迭代。',
          )}</p>
          <div className="hc-row wrap" style={{ gap: 10, marginTop: 8 }}>
            <Button to={primaryTo} variant="primary" size="lg">{primaryLabel} <em aria-hidden="true">→</em></Button>
            <Button to="/docs" size="lg">{t('Read the docs', '阅读文档')}</Button>
            {!user && <Button to="/login?next=%2Fconsole" variant="ghost" size="lg">{t('Sign in', '登录')}</Button>}
          </div>
          <p className="hc-small hc-mute" style={{ marginTop: 4 }}>
            {t(
              'Web games only (runs directly in a browser page). For individual natural-person creators — company and business accounts are not supported.',
              '仅支持网页游戏（在浏览器页面中直接运行）。仅面向个人创作者，不支持企业或公司账户。',
            )}
          </p>
        </div>
      </div>

      <section className="ap-sec">
        <div className="ap-feats">
          {PILLARS().map((p) => (
            <div className="ap-feat" key={p.icon}>
              <span className="ap-ic accent"><Icon kind={p.icon} /></span>
              <h3>{p.title}</h3>
              <p>{p.text}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="ap-sec">
        <header>
          <h2>{t('Start with an AI agent, the CLI, or a web export', '用 AI 智能体、命令行或引擎导出开干')}</h2>
          <span className="hc-spacer" />
          <Button to="/docs#connect" size="sm">{t('Setup guides', '配置指南')} →</Button>
        </header>
        <div className="ap-panel">
          <ConnectChoice />
          <p className="hc-small hc-mute">
            {t(
              'Using a game engine or CI? Export to HTML5 / WebGL from Godot, Unity, Cocos Creator, Construct or GameMaker and upload from the console or with the hearthcade command line.',
              '使用游戏引擎或 CI？从 Godot、Unity、Cocos Creator、Construct 或 GameMaker 导出 HTML5 / WebGL 后，可直接在控制台或通过 hearthcade 命令行上传。',
            )}{' '}
            <Button to="/docs#engines" variant="ghost" size="sm">{t('Game engines & CLI', '引擎与命令行')} →</Button>
          </p>
        </div>
      </section>

      <div className="ap-split even">
        <section className="ap-panel">
          <header>
            <h3>{t('One-time license, no subscription', '一次性许可，非订阅')}</h3>
            <span className="hc-spacer" />
            <Button to="/license" size="sm">{t('View licenses', '查看许可')} →</Button>
          </header>
          <Ticks items={[
            t(
              'Choose {term} for {len} or {life} for lifetime access — one-time payments, never auto-renewed.',
              '{term} 有效 {len}，或 {life} 永久有效——一次性付清，绝不自动续费。',
              {
                term: termCents > 0 ? gbp(termCents) : t('Free', '免费'),
                len: formatTerm(termDays),
                life: lifeCents > 0 ? gbp(lifeCents) : t('Free', '免费'),
              },
            ),
            releaseTerms(s),
            ...(s.paid_games_enabled ? [gameCommission(s)] : []),
            t(
              'For individual natural-person creators only (solo or collaborating on a project; the project owner is always the payee). Company and business accounts are not supported.',
              '仅面向个人自然人创作者（可单人或邀请协作成员，收款人始终为项目所有者本人），不支持企业或公司账户。',
            ),
          ]} />
        </section>

        <section className="ap-panel">
          <header>
            <h3>{t('Creator Store', '创作者商店')}</h3>
            <span className="hc-spacer" />
            <Button to="/creator-store" size="sm">{t('Browse skills', '浏览技能')} →</Button>
          </header>
          <p>{t(
            'Do not start every idea from scratch. Every game that opens up its implementation lists a build skill kept in step with each release — copy proven practices into your agent, or share yours for free to lower your game\'s platform cut. Source code is never shared.',
            '不必每个想法都从零摸索。每款开放实现的游戏都会提供随版本同步更新的构建技能——复制成熟做法给你的智能体，或免费分享你的技能来降低游戏平台抽成。源代码永远不会被分享。',
          )}</p>
          <div>
            <Button to="/creator-store" variant="primary" size="sm">{t('Open the Creator Store', '打开创作者商店')} <em aria-hidden="true">→</em></Button>
          </div>
        </section>
      </div>
    </div>
  );
}

export function CreatorsSkeleton() {
  return (
    <Skeleton className="ap-flow">
      <div className="ap-head">
        <div className="hc-col" style={{ gap: 10 }}>
          <div><Badge tone="accent">{t('For individual creators', '面向个人创作者')}</Badge></div>
          <h1>{t('Turn ideas into playable web games, fast.', '让想法轻松落地，快速做出可玩游戏。')}</h1>
          <p>{t(
            'A lightweight web game publishing platform for individual creators (solo or collaborating on a project). Skip heavyweight setups and long approval queues — test ideas effortlessly, ship playable browser builds in minutes, and iterate on every release.',
            '面向个人创作者（单人或邀请协作成员）的轻量级网页游戏发布平台。告别重度工程配置与漫长审核排队——轻松验证创意、几分钟产出可玩版本，并持续高频迭代。',
          )}</p>
          <div className="hc-row wrap" style={{ gap: 10, marginTop: 8 }}>
            <SkBtn size="lg" w={164} />
            <SkBtn size="lg" w={132} />
          </div>
        </div>
      </div>

      <section className="ap-sec">
        <div className="ap-feats">
          {PILLARS().map((p) => (
            <div className="ap-feat" key={p.icon}>
              <span className="ap-ic accent"><Icon kind={p.icon} /></span>
              <h3>{p.title}</h3>
              <p>{p.text}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="ap-sec">
        <header><h2>{t('Start with an AI agent, the CLI, or a web export', '用 AI 智能体、命令行或引擎导出开干')}</h2></header>
        <div className="ap-panel"><ConnectChoice pending /></div>
      </section>

      <div className="ap-split even">
        <section className="ap-panel"><header><h3>{t('One-time license, no subscription', '一次性许可，非订阅')}</h3></header><SkText lines={4} /></section>
        <section className="ap-panel"><header><h3>{t('Creator Store', '创作者商店')}</h3></header><SkText lines={3} /></section>
      </div>
    </Skeleton>
  );
}

// Creator Docs (/docs): 2-column .ap-docs layout (section list, which marks the section in view, + prose article).
import { useEffect, useState } from 'react';
import { bytes, Link, price, t, useApp } from '../lib';
import { termLength } from './License';
import { gameCommission, releaseTerms } from '../license-terms';
import { Code, Table, Ticks } from '../ui';
import { ConnectChoice, starterPrompt } from './Creators';
import { docsGroups } from './DocsSkeleton';

export const CLI_ENGINES = 'unity, godot, cocos, construct, gamemaker, defold, playcanvas, rpgmaker, laya, gdevelop, emscripten, bevy';

const DOC_IDS = ['connect', 'prompt', 'rules', 'engines', 'cli', 'features', 'progress', 'metadata', 'services', 'storage', 'money', 'team'] as const;

export function Docs() {
  const { config } = useApp(), s = config.settings;
  const [active, setActive] = useState<string>(() => location.hash.slice(1) || 'connect');

  useEffect(() => {
    const id = location.hash.slice(1);
    if (id) document.getElementById(id)?.scrollIntoView();
    if (typeof IntersectionObserver !== 'function') return;
    const io = new IntersectionObserver((entries) => {
      const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (vis) setActive(vis.target.id);
    }, { rootMargin: '-15% 0px -68% 0px' });
    DOC_IDS.forEach((k) => { const el = document.getElementById(k); if (el) io.observe(el); });
    return () => io.disconnect();
  }, []);

  // On a narrow screen the section list is one sideways-scrolling row: keep the section in view visible in it.
  useEffect(() => {
    const row = document.querySelector<HTMLElement>('.ap-doc-links'), a = row?.querySelector<HTMLElement>(`a[href="#${active}"]`);
    if (!row || !a || row.scrollWidth <= row.clientWidth) return;
    const l = a.offsetLeft - row.offsetLeft, r = l + a.offsetWidth;
    if (l < row.scrollLeft || r > row.scrollLeft + row.clientWidth - 32) row.scrollTo({ left: Math.max(0, l - 16), behavior: 'smooth' });
  }, [active]);

  const groups = docsGroups();

  return (
    <div className="ap-docs">
      <nav aria-label={t('Docs', '文档')}>
        <div className="ap-doc-links">
          {groups.map((g) => (
            <div key={g.cap}>
              <div className="cap">{g.cap}</div>
              {g.items.map(([id, label]) => (
                <a key={id} href={`#${id}`} aria-current={active === id ? 'page' : undefined} onClick={() => setActive(id)}>{label}</a>
              ))}
            </div>
          ))}
        </div>
      </nav>

      <article className="ap-doc">
        <h1>{t('Make a game here', '在这里发布游戏')}</h1>
        <p>{t('A lightweight web game publishing platform for individual creators — turn ideas into playable games fast, verify every build in a real browser, and iterate without heavyweight pipelines or review queues.', '面向个人创作者的轻量级网页游戏发布平台——让想法快速变成可玩游戏，每个版本经真实浏览器自动验证，告别重度流程与审核排队。')}</p>

        <div className="ap-panel">
          <header><h3>{t('Why HearthCade', '为什么选择 HearthCade')}</h3></header>
          <Ticks items={[
            t('Idea to playable in minutes: work in the Workbench, connect Claude, ChatGPT or Cursor, or upload a web export with the CLI.', '想法几分钟变可玩：在工作台协作、连接你常用的 AI 智能体，或通过命令行上传引擎网页导出包。'),
            t('Built for rapid iteration: separate preview and live links, automated real-browser verification, instant rollback, and zero human review queues.', '为快速迭代而生：独立预览与正式链接、真实浏览器自动验证、秒级回滚，无需人工审核排队。'),
            t('Lightweight for individual creators: cloud hosting, saves, leaderboards, multiplayer and six-language listings are built in. Solo or collaborating with other individuals on a project — company and business accounts are not supported.', '专为个人创作者轻装上阵：托管、云存档、排行榜、多人房间与六国语言商店页开箱即用。支持单人或邀请协作成员，不支持企业或公司账户。'),
          ]} />
        </div>

        <section id="connect" className="hc-col gap-4">
          <h2>{t('Connect your agent', '连接你的智能体')}</h2>
          <p>{t('There are two ways to work with an agent, and we recommend the first. In the HearthCade workbench, your agents run on your computer and you work with them in the console, next to your games. The other way keeps you in the agent you already use: add HearthCade to Claude, ChatGPT, Codex or Cursor and it calls the platform\'s tools from there. Both reach the same tools, games and versions.', '与智能体协作有两种方式，推荐第一种。在 HearthCade 工作台中，智能体在你的电脑上运行，你在控制台里、在你的游戏旁边与它们协作。另一种方式让你留在已经在用的智能体里：把 HearthCade 添加到 Claude、ChatGPT、Codex 或 Cursor，由它在那里调用平台的工具。两种方式使用相同的工具、游戏和版本。')}</p>
          <div className="ap-panel"><ConnectChoice /></div>
          <h3>{t('Agent teams in the workbench', '工作台中的智能体团队')}</h3>
          <p>{t('The workbench is not just a line to one agent. It has its own orchestration layer: agents you start in the same game folder form a team, and the workbench coordinates them.', '工作台不只是连到一个智能体。它有自己的编排层：在同一个游戏文件夹中启动的智能体组成一个团队，由工作台协调。')}</p>
          <ul>
            <li>{t('To start, open a terminal in your game\'s folder and run the one command the workbench page shows for your system: in PowerShell on Windows (not Command Prompt), in Terminal on macOS, in any terminal on Linux (the page also gives a wget version for computers without curl). It needs nothing installed first, and the window stays open while your agents work (Ctrl+C there stops them). That folder becomes the workspace: every agent you then pick and start from the page works in it, with its files. Run the command in another folder to work there too. From then on that computer runs the agents, and you can use the workbench from any device signed in to your account: start agents, lead them and approve their work from a phone, a tablet or another computer.', '开始时，在你的游戏文件夹中打开终端，运行工作台页面为你的系统给出的那一行命令：Windows 上在 PowerShell 中运行（不是命令提示符），macOS 上在“终端”中，Linux 上在任意终端中（没有 curl 的电脑，页面也给出 wget 版本）。无需事先安装任何东西，智能体工作时这个窗口要保持打开（在其中按 Ctrl+C 可停止它们）。这个文件夹就是工作区：之后你在页面上选择并启动的每个智能体都会在其中使用它的文件工作。要在另一个文件夹工作，在那里也运行一次命令。此后由那台电脑运行智能体，你可以在登录此账号的任何设备上使用工作台：在手机、平板或其他电脑上启动智能体、指挥它们并批准它们的工作。')}</li>
            <li>{t('One agent leads. You talk to the lead; it plans the work and hands out tasks to the others, who report back to it. You can make another agent the lead at any time, and the open tasks and shared notes move with it.', '一个智能体担任主导。你与主导对话，它规划工作并把任务分给其他成员，成员向它汇报。你可以随时让另一个智能体担任主导，进行中的任务和共享记录会一并转交。')}</li>
            <li>{t('The lead can recruit its own team. Tell it what you want to build (or press Recruit members beside the message box) and it proposes members from the agents on your computer, each with a name, a role and the folders it may write to. Nothing starts until you untick the ones you do not want and press Recruit on the card; adding agents yourself works as before.', '主导可以自己招募团队。告诉它你想做什么（或点输入框旁的“招募成员”），它会从你电脑上可用的智能体中提出成员方案，每个成员带有名字、角色和可写入的文件夹。在你去掉不想要的成员并点卡片上的“招募”之前，什么都不会启动；自己添加智能体的方式照旧可用。')}</li>
            <li>{t('Give each member a role, such as programmer, artist or tester, and the folders it may write to. Writes outside those folders are refused while it works on a task.', '为每个成员设定角色（例如程序、美术或测试）以及它可以写入的文件夹。执行任务时，写到这些文件夹以外的请求会被拒绝。')}</li>
            <li>{t('You stay in charge: requests to run commands or edit files come to you, and you can step in and talk to any member directly. The lead then gets a summary of what changed.', '决定权始终在你：运行命令或编辑文件的请求会交给你审批，你也可以随时直接与任何成员对话，之后主导会收到变更摘要。')}</li>
            <li>{t('Use it from any device. One computer runs the agents and the connection to HearthCade; every other device is a remote control for it. Open the workbench on your phone, tablet or another computer, signed in to the same account, and you get the same agents, sessions, approvals and team tasks, with the same features. Keep the command window open on the computer that runs them. The \'Any device\' button at the bottom of the workbench\'s left panel explains this too.', '在任何设备上使用。由一台电脑运行智能体并保持与 HearthCade 的连接，其他设备都是它的遥控器。在手机、平板或另一台电脑上登录同一账号并打开工作台，就能看到同样的智能体、会话、审批和团队任务，功能完全相同。运行智能体的那台电脑上，命令窗口要保持打开。工作台左侧面板底部的“多设备”按钮也会说明这一点。')}</li>
            <li>{t('Limits keep a team from going in circles: how many tasks the lead may hand out for each of your messages, how many times a task may be redone, and how long a task may run. When a limit is reached, the team pauses until you say how to go on.', '上限防止团队兜圈子：每条消息最多分派多少任务、单个任务最多返工几次、单个任务最长运行多久。达到上限时，团队会暂停，等你决定如何继续。')}</li>
          </ul>
        </section>

        <section id="prompt" className="hc-col gap-4">
          <h2>{t('Your first prompt', '第一句指令')}</h2>
          <p>{t('Then ask for a game in plain words. Something like:', '然后用平常的话提出需求，比如：')}</p>
          <Code text={starterPrompt()} />
        </section>

        <section id="rules" className="hc-col gap-4">
          <h2>{t('The rules', '规则')}</h2>
          <p>{t('Web games only: games that run in a browser page. Native, mobile, console and desktop builds are not accepted. Beyond that, genre, engine, art direction, camera and controls are never prescribed or scored.', '仅支持网页游戏：在浏览器页面中运行的游戏。不接受原生、移动端、主机或桌面端构建。除此之外，题材、引擎、美术风格、镜头与操作方式从不设限，也不评分。')}</p>
          <ul className="ticks ap-doc-points">
            <li><strong>{t('A game is a web page', '游戏就是一个网页')}</strong> {t('index.html at the root, with whatever it loads beside it. HTML, JavaScript, CSS and WebAssembly; engines that export to the web work too. Programs, installers and app store links are refused.', '根目录放 index.html，旁边是它加载的文件。HTML、JavaScript、CSS 与 WebAssembly；可导出网页版本的引擎同样适用。程序、安装包与应用商店链接会被拒绝。')}</li>
            <li><strong>{t('Say when it is ready', '告知何时就绪')}</strong> {t('Call GCP.ready() once, after the first playable frame is on screen.', '在第一帧可玩画面出现后调用一次 GCP.ready()。')}</li>
            <li><strong>{t('Stay alive', '保持运行')}</strong> {t('Keep rendering, throw no uncaught errors, and survive keyboard, mouse and touch.', '持续渲染，不抛出未捕获的错误，并经得住键盘、鼠标与触摸操作。')}</li>
            <li><strong>{t('Say what it shows', '如实声明内容')}</strong> {t('Declare violence, sexual content and other themes. Mature games are allowed when declared; adults-only games are shown as 18+. Explicit sexual content is never allowed.', '声明暴力、性内容及其他主题。如实声明的成人向游戏可以发布；仅限成人的游戏显示为 18+。露骨的性内容一律不允许。')}</li>
            <li><strong>{t('Fit its storage', '不超出存储空间')}</strong> {t('All its files together stay within the game\'s storage, the largest file and the file count.', '全部文件合计不超过游戏的存储空间，并遵守单个文件大小与文件数量的限制。')}</li>
            <li><strong>{t('List it in its languages', '用它的语言上架')}</strong> {t('For every platform language the game is played in, the store listing is in that language too.', '游戏支持的每种平台语言，商店信息也要提供该语言的版本。')}</li>
          </ul>
          <p><Link className="hc-link" to="/docs/guide/platform-contract">{t('Read the full platform contract', '阅读完整的平台约定')} →</Link></p>
        </section>

        <section id="engines" className="hc-col gap-4">
          <h2>{t('Game engines', '游戏引擎')}</h2>
          <p>{t('Any engine with a web export can publish here. Export the game to Web, HTML5 or WebGL in its engine and upload the export folder as it is: compressed builds, threaded builds and large WebAssembly files are taken, and you do not edit the export\'s index.html. Unreal Engine and CryEngine are not supported, because neither has a maintained web export.', '任何能导出网页版本的引擎都可以在这里发布。在引擎中把游戏导出为 Web、HTML5 或 WebGL，然后原样上传导出文件夹：压缩构建、多线程构建和大型 WebAssembly 文件都可以，也不需要修改导出的 index.html。不支持 Unreal Engine 与 CryEngine，因为两者都没有仍在维护的网页导出。')}</p>
          <Table dense className="ap-doc-engines">
            <thead><tr><th scope="col">{t('Engine', '引擎')}</th><th scope="col">{t('Export', '导出')}</th><th scope="col">{t('Settings', '设置')}</th></tr></thead>
            <tbody role="rowgroup">{([
              ['Unity 2020+', 'WebGL', t('Any Compression Format; Brotli is the smallest. Name Files As Hashes is fine.', '任意 Compression Format，Brotli 体积最小。可以开启 Name Files As Hashes。')],
              ['Godot 3, 4', 'Web · HTML5', t('Thread Support off unless the game needs it. Turn off Progressive Web App.', '除非游戏需要，否则关闭 Thread Support。关闭 Progressive Web App。')],
              ['Cocos Creator 2.4, 3.x', 'Web Mobile · Web Desktop', t('As exported. MD5 Cache is fine.', '按导出结果上传。可以开启 MD5 Cache。')],
              ['Construct 3', 'Web (HTML5)', t('As exported.', '按导出结果上传。')],
              ['GameMaker', 'HTML5 · GX.games', t('Unzip a GX.games export and upload the folder.', '解压 GX.games 的导出包，上传解压后的文件夹。')],
              ['Defold · PlayCanvas · LayaAir · Egret · GDevelop', 'HTML5 · Web', t('As exported.', '按导出结果上传。')],
              ['RPG Maker MV, MZ', 'Web browsers', t('As exported; encrypted images and audio are fine.', '按导出结果上传；加密的图片和音频也可以。')],
              ['Bevy · macroquad · Ebitengine · raylib · SDL · LÖVE · PICO-8', 'wasm-bindgen · Emscripten', t('Use relative paths.', '使用相对路径。')],
              ['Phaser · PixiJS · Three.js · Babylon.js', t('Your bundler\'s build', '打包工具的构建产物'), t('Relative paths, and call GCP.ready() from your code.', '使用相对路径，并在代码中调用 GCP.ready()。')],
            ] as [string, string, string][]).map(([engine, target, notes]) => (
              <tr key={engine} role="row">
                <td role="cell"><b>{engine}</b></td>
                <td role="cell"><span className="ap-doc-mobile-label" aria-hidden="true">{t('Export', '导出')}</span>{target}</td>
                <td role="cell"><span className="ap-doc-mobile-label" aria-hidden="true">{t('Settings', '设置')}</span>{notes}</td>
              </tr>
            ))}</tbody>
          </Table>
          <Ticks items={[
            t('Compressed files (.br, .gz and Unity\'s .unityweb) are served the way the engine expects, and count against storage at their compressed size.', '压缩文件（.br、.gz 与 Unity 的 .unityweb）会按引擎期望的方式提供，并按压缩后的大小计入存储空间。'),
            t('A game that never calls GCP.ready() is started by the platform\'s adapter for its engine once the first frames are drawn.', '从不调用 GCP.ready() 的游戏，会在画出最初几帧后由平台为该引擎准备的适配器启动。'),
            t('A threaded build that needs SharedArrayBuffer is detected and served cross-origin isolated.', '需要 SharedArrayBuffer 的多线程构建会被自动识别，并以跨源隔离的方式提供。'),
            t('Saves, leaderboards and achievements are reached through a bridge for each engine, which your agent\'s engine_kit tool or the command line\'s init adds.', '存档、排行榜与成就通过各引擎的桥接文件调用，由智能体的 engine_kit 工具或命令行的 init 添加。'),
            t('An engine export follows the same rules as every game: the browser check, the storage limits, and no programs or installers, compressed ones included.', '引擎导出的游戏与所有游戏遵守相同的规则：浏览器验证、存储空间限制，以及不得包含程序或安装包（压缩后的也不行）。'),
          ]} />
          <p><Link className="hc-link" to="/docs/guide/engines">{t('Read the engines guide', '阅读引擎指南')} →</Link></p>
        </section>

        <section id="cli" className="hc-col gap-4">
          <h2>{t('Command line', '命令行')}</h2>
          <p>{t('The hearthcade command line publishes a game from a terminal or a CI job, without an agent. It is one file with no dependencies and needs Node 18 or newer. It signs in through your browser, as an agent does: there are no API keys.', 'hearthcade 命令行无需智能体，就能从终端或 CI 任务发布游戏。它只有一个文件，没有依赖，需要 Node 18 或更高版本。它和智能体一样通过浏览器登录：不存在 API 密钥。')}</p>
          <Code text={`curl -fsS ${config.origin}/cli/hearthcade.mjs -o hearthcade.mjs\nnode hearthcade.mjs login                # approve the link in any browser\nnode hearthcade.mjs init --engine godot  # link the engine project to a game\nnode hearthcade.mjs deploy               # upload, preview, wait for the check\nnode hearthcade.mjs deploy --publish     # ...and go live once verified`} />
          <Table dense className="ap-doc-cli">
            <thead><tr><th scope="col">{t('Command', '命令')}</th><th scope="col">{t('What it does', '作用')}</th></tr></thead>
            <tbody>{([
              ['login', t('Shows a sign-in link and a code to approve in any browser. The sign-in is saved on this computer.', '显示登录链接和验证码，可在任意浏览器中批准。登录信息保存在这台电脑上。')],
              ['login --ci', t('Signs in for a CI job: prints the HEARTHCADE_AUTH secret and saves nothing.', '为 CI 任务登录：输出 HEARTHCADE_AUTH 密钥，不保存任何内容。')],
              ['init --engine <engine>', t('Links the folder to a project, creating one if needed. Writes hearthcade.json and adds the engine\'s bridge files, gcp.json and editor plugin.', '把文件夹关联到一个项目，没有项目时会新建。写入 hearthcade.json，并添加该引擎的桥接文件、gcp.json 与编辑器插件。')],
              ['deploy [folder]', t('Uploads the files that changed, deploys a preview and waits for the browser check. When the version fails, it lists each failed check with its fix and exits with code 1.', '上传有变化的文件，部署预览并等待浏览器验证。版本未通过时，会列出每项未通过的检查及修复方法，并以退出码 1 结束。')],
              ['deploy --publish', t('The same, and then makes the verified version live.', '同上，并在验证通过后让该版本上线。')],
              ['status', t('Shows which version is live, which is in preview, and the results of the latest versions.', '显示当前上线的版本、预览中的版本，以及最近几个版本的结果。')],
              ['logout', t('Removes the saved sign-in from this computer.', '从这台电脑上移除已保存的登录信息。')],
            ] as [string, string][]).map(([cmd, what]) => <tr key={cmd}><td className="hc-code">{cmd}</td><td>{what}</td></tr>)}</tbody>
          </Table>
          <Ticks items={[
            t('Engines for init: {list}.', 'init 支持的引擎：{list}。', { list: CLI_ENGINES }),
            t('hearthcade.json holds the project and the export folder, so later deploys need no arguments. It holds no secret, so commit it with the game.', 'hearthcade.json 记录项目与导出文件夹，之后的部署不需要任何参数。其中没有密钥，可以和游戏一起提交到仓库。'),
            t('Options for deploy: --project picks the game, --note describes the version, --patch-notes goes with --publish, --no-wait returns before the check ends, and --keep leaves files the folder no longer has.', 'deploy 的选项：--project 指定游戏，--note 描述该版本，--patch-notes 配合 --publish 使用，--no-wait 不等验证结束就返回，--keep 保留文件夹中已不存在的文件。'),
            t('For GitHub Actions, store what login --ci prints as the secret HEARTHCADE_AUTH and copy the workflow template to .github/workflows/. The secret lasts 30 days. Other CI systems use the HEARTHCADE_AUTH and HEARTHCADE_PROJECT variables the same way.', '在 GitHub Actions 中，把 login --ci 输出的内容保存为密钥 HEARTHCADE_AUTH，并把工作流模板复制到 .github/workflows/。密钥有效期 30 天。其他 CI 系统以同样的方式使用 HEARTHCADE_AUTH 与 HEARTHCADE_PROJECT 变量。'),
            t('To end a sign-in everywhere, revoke "hearthcade CLI" or "hearthcade CI" under connected agents in the console.', '要在所有地方结束登录，请在控制台的“已连接的智能体”中撤销“hearthcade CLI”或“hearthcade CI”。'),
          ]} />
          <p><Link className="hc-link" to="/docs/guide/engines#the-command-line">{t('Read the command line reference', '阅读命令行参考')} →</Link> · <Link className="hc-link" to="/docs/guide/github-action">{t('Open the GitHub Actions template', '打开 GitHub Actions 模板')} →</Link></p>
        </section>

        <section id="features" className="hc-col gap-4">
          <h2>{t('What every game gets', '每款游戏自带的能力')}</h2>
          <ul className="ticks ap-doc-points">
            <li><strong>{t('Hosted for you', '托管无忧')}</strong> {t('Every version is served from Cloudflare\'s network close to players, at a preview address and a live one, with nothing to host or scale.', '每个版本都由贴近玩家的 Cloudflare 网络提供服务，预览与正式版各有地址，无需自建托管或扩容。')}</li>
            <li><strong>{t('Multiplayer', '多人游戏')}</strong> {t('Realtime rooms, server-run matches with matchmaking, and invites to the player\'s friends.', '实时房间、带匹配的服务端对局，以及邀请玩家的好友。')}</li>
            <li><strong>{t('Saves and leaderboards', '存档与排行榜')}</strong> {t('Each player\'s progress saved per game, player stats, shared game data and leaderboards.', '按游戏保存每位玩家的进度、玩家统计、游戏共享数据与排行榜。')}</li>
            <li><strong>{t('Real numbers', '真实数据')}</strong> {t('Plays, time played, ratings, sales and the errors real players hit, per version.', '按版本统计的游玩次数、时长、评分、销量以及真实玩家遇到的错误。')}</li>
          </ul>
          <Ticks items={[
            t('Each preview is opened in a real browser: it must boot, keep rendering, show a picture, survive input and throw no errors.', '每个预览都会在真实浏览器中打开：必须能启动、持续渲染、有画面、经得住输入且没有报错。'),
            t('A verified version goes live with one instruction once the platform\'s own checks pass. No person reviews it, except a game the test browser cannot run (one that needs WebGPU), which an admin approves.', '通过验证的版本在平台自身的检查通过后，只需一句指令即可上线。无需人工审核，只有测试浏览器无法运行的游戏（需要 WebGPU 的游戏）需由管理员批准。'),
            t('Every version is kept. Roll back in a second, or take the game offline whenever you like.', '保留所有版本。可秒级回滚，也可随时下线。'),
          ]} />
        </section>

        <section id="progress" className="hc-col gap-4">
          <h2>{t('Player progress', '玩家进度')}</h2>
          <p>{t('Every game keeps each player\'s progress with the platform, so it follows them to any device and survives new versions. Players are always signed in, and everything below belongs to one player in one game: the platform checks the signed play session on every call, so a game can never read or change another player\'s data, or another game\'s.', '每款游戏都把每位玩家的进度交给平台保存，换设备、出新版本都不会丢。玩家始终处于登录状态，以下所有数据都只属于某一位玩家在某一款游戏中的记录：平台在每次调用时都会校验签名的游玩会话，游戏无法读取或修改其他玩家或其他游戏的数据。')}</p>
          <Code text={`// load before the first playable frame\nconst save = (await GCP.save.get('slot1')) || { v: 1, level: 1 };\n\n// save at checkpoints and when the tab is hidden (JSON, 256 KB per key)\nawait GCP.save.set('slot1', { v: 1, level: 4, coins: 120 });\n\n// numbers worth tracking: add, max, min, set\nawait GCP.playerStats.add('levels_cleared');\nawait GCP.playerStats.max('best_combo', 17);\n\n// what the platform recorded by itself: sessions, play time, first and last played\nconst record = await GCP.playRecord();\n\n// optional, for the player's Continue row: where they are, and landing them in the saved run\nGCP.resume.set({ label: 'Act 2, Floor 14', progress: 0.4 });\nif (GCP.launch.continue && save.run) startRun(save.run);`} />
          <Ticks items={[
            t('Recorded for every game without any code: sessions, time played, first and last played, best leaderboard scores.', '无需任何代码即可为每款游戏记录：游玩次数、游玩时长、首次与最近游玩时间、排行榜最佳成绩。'),
            t('Preview and live keep separate data, and the browser check plays under a throwaway identity, so testing never touches real progress.', '预览与正式版的数据互相独立，浏览器验证使用一次性身份，测试永远不会影响真实进度。'),
            t('Players see their own progress on the game page and can reset it. Creators see totals and averages, never one player\'s data.', '玩家可在游戏页面查看并重置自己的进度。创作者只能看到总数与平均值，看不到任何单个玩家的数据。'),
          ]} />
          <p><Link className="hc-link" to="/docs/guide/saves">{t('Read the saves guide', '阅读存档指南')} →</Link></p>
        </section>

        <section id="metadata" className="hc-col gap-4">
          <h2>{t('Game metadata', '游戏元数据')}</h2>
          <p>{t('Every game describes itself the same way, so its store page can tell a player before they press Play what kind of game it is, who it is for, whether it runs on their device and whether it speaks their language. Your agent declares it with the game_metadata tool, which lists what is missing, the values each field accepts and a suggestion detected from the code.', '每款游戏都以同样的方式描述自己，让商店页面在玩家点击“游玩”之前就能说明：这是什么类型的游戏、适合谁、能否在他们的设备上运行、是否支持他们的语言。智能体通过 game_metadata 工具声明这些信息，该工具会列出缺少的项目、每个字段可接受的值，以及根据代码检测得出的建议。')}</p>
          <Table dense className="ap-doc-meta">
            <thead><tr><th scope="col">{t('Field', '字段')}</th><th scope="col">{t('What it says', '说明')}</th><th scope="col">{t('To publish', '发布要求')}</th></tr></thead>
            <tbody>{([
              ['genre', t('One primary genre from a fixed list of 24, and up to two more', '从 24 种固定类型中选择一个主类型，另可再选两个'), true],
              ['tags', t('2 to 8 tags from the platform list: setting and theme, mood, gameplay, players, visual style and view. Other words are refused; the store\'s filters and tag pages are built from them.', '从平台标签中选择 2 到 8 个：背景与题材、氛围、玩法、玩家、画面风格与视角。其他词语会被拒绝；商店的筛选与标签页面都基于这些标签。'), true],
              ['requirements', t('Graphics, browser features, input, devices and orientation', '图形接口、浏览器功能、操作方式、设备与屏幕方向'), true],
              ['languages', t('Each language with interface, voice and subtitles, and whether the game follows the platform language', '每种语言的界面、语音与字幕支持，以及游戏是否跟随平台语言'), true],
              ['players', t('Minimum and maximum players, and the modes: single, co-op or versus, local or online', '最少与最多玩家人数，以及模式：单人、合作或对战，同屏或在线'), true],
              ['content', t('Violence, blood, language, fear, sexual content, drugs, gambling, adult themes, flashing lights, player chat. The platform works out the age rating from these. Mature games are allowed when declared: they are shown as 18+, blurred, behind a warning players confirm. Explicit sexual content (pornography, sexual activity) is never allowed, declared or not. The review plays the game and refuses undeclared sexual content or violence.', '暴力、血腥、粗口、恐怖、性内容、药物、赌博、成人主题、闪烁画面、玩家聊天。平台据此得出年龄分级。成人向游戏在如实声明后允许发布：显示为 18+、封面模糊，并在玩家确认警告后才能开始。露骨的性内容（色情、性行为）无论是否声明都不允许。审核会实际游玩游戏，未声明的性内容或暴力将被拒绝。'), true],
              ['session_minutes', t('How long a typical session lasts', '一局通常持续多久'), false],
              ['progress', t('Cloud saves, leaderboards, offline play', '云存档、排行榜、离线游玩'), false],
              ['accessibility', t('Remappable controls, colour-blind modes, subtitles and seven more', '可自定义按键、色盲模式、字幕等十项功能'), false],
              ['listing_language', t('The language the title, tagline, description and cover are written in (worked out from the text when not set)', '标题、简介、描述与封面所用的语言（未设置时根据文字判断）'), false],
              ['listing_translations', t('The title, tagline, description and controls in every other platform language the game is played in. Players see the listing in their platform language when the game supports it, else in English, else in the game\'s own language. Required for each platform language the game declares.', '游戏支持的每种平台语言下的标题、简介、描述与操作说明。玩家的平台语言若被游戏支持，就以该语言显示，否则显示英文，再否则显示游戏自身的语言。游戏声明的每种平台语言都必须提供。'), true],
              ['covers', t('A cover per language (update_project), for covers that show the game\'s name or other text', '每种语言各自的封面（update_project），适用于带有游戏名称或其他文字的封面'), false],
            ] as [string, string, boolean][]).map(([k, d, req]) => <tr key={k}><td className="hc-code">{k}</td><td>{d}</td><td className="req">{req ? t('Required', '必填') : t('Recommended', '建议填写')}</td></tr>)}</tbody>
          </Table>
          <Code text={`// gcp.json, frozen with each version\n{\n  "requirements": { "graphics": "webgl2", "input": ["keyboard", "touch"], "devices": ["desktop", "mobile"] },\n  "languages": { "default": "en", "supported": [{ "code": "en" }, { "code": "ja", "subtitles": true }], "follows_platform": true },\n  "players": { "min": 1, "max": 4, "modes": ["single", "coop-online"] },\n  "content": { "violence": "cartoon", "flashing_lights": false },\n  "session_minutes": 10,\n  "progress": { "cloud_saves": true, "leaderboards": true },\n  "accessibility": ["pause-anytime", "remappable-controls"]\n}`} />
          <Ticks items={[
            t('Genre, tags and translated listings belong to the project and apply at once. Everything in gcp.json belongs to one version, so a rollback brings back the metadata that matched that code.', '类型、标签与翻译后的商品信息属于项目，立即生效。gcp.json 中的内容属于单个版本，因此回滚时会一并恢复与该代码相符的元数据。'),
            t('Publishing is refused until the required fields are on record. Rolling back is never blocked.', '在必填字段齐全之前，发布会被拒绝。回滚永远不受影响。'),
            t('The platform scans the code at every deploy. Anything the declaration leaves out is shown as detected, and anything that disagrees with the code is reported to your agent.', '平台在每次部署时都会扫描代码。声明中缺少的内容会以“检测得出”的形式显示，与代码不符的地方会报告给你的智能体。'),
          ]} />
          <p><Link className="hc-link" to="/docs/guide/game-metadata">{t('Read the full metadata specification', '阅读完整的元数据规范')} →</Link> · <Link className="hc-link" to="/docs/guide/game-metadata#cover-image">{t('Read the cover image spec', '阅读封面图规范')} →</Link></p>
        </section>

        <section id="services" className="hc-col gap-4">
          <h2>{t('Platform services', '平台服务')}</h2>
          <p>{t('Everything below is ready for every game, with no keys, setup or backend of your own. The game reaches it through the injected GCP object; your agent reaches it through the platform\'s MCP tools. Agents can list it all, with this platform\'s limits, with the platform_services tool.', '以下能力对每款游戏开箱即用，无需密钥、配置或自建后端。游戏通过平台注入的 GCP 对象调用，智能体通过平台的 MCP 工具调用。智能体可用 platform_services 工具列出全部服务及本平台的限制。')}</p>
          <div className="ap-panel">
            <div className="ap-list">
              {([
                [t('Hosting and versions', '托管与版本'), t('Every version is served from Cloudflare\'s network, preview and live at separate addresses. Every version is kept for rollback.', '每个版本都由 Cloudflare 网络提供服务，预览与正式版使用不同地址。所有版本都会保留，可随时回滚。'), 'deploy_preview · publish · rollback'],
                [t('Player accounts', '玩家账户'), t('Every game is opened by a signed-in player. The game gets their id and display name, never an email or password.', '每款游戏都由已登录的玩家打开。游戏可获得玩家 ID 与显示名称，永远拿不到邮箱或密码。'), 'GCP.player'],
                [t('Saves, stats and play record', '存档、统计与游玩记录'), t('Cloud saves and named numbers per player and game, plus sessions and play time recorded by the platform.', '按玩家和游戏保存的云存档与具名数值，以及平台自动记录的游玩次数和时长。'), 'GCP.save · GCP.playerStats · GCP.playRecord()'],
                [t('Shared data and leaderboards', '共享数据与排行榜'), t('Game-wide data every player reads, written only by you or your server code, and boards that keep each player\'s best.', '所有玩家都能读取、只有你或你的服务端代码能写入的全局数据，以及保留每位玩家最佳成绩的排行榜。'), 'GCP.shared · GCP.leaderboard · game_data'],
                [t('Multiplayer rooms', '多人房间'), t('Realtime rooms by name, with a host, host migration, a snapshot for late joiners and smooth remote movement.', '按房间名加入的实时房间，带主机、主机迁移、供后加入者使用的快照，以及平滑的远端移动。'), 'GCP.room(name) · GCP.smooth() · game_room'],
                [t('Matches and matchmaking', '对局与匹配'), t('For competitive games: your server/match.js runs on the platform at a fixed tick, with matchmaking, ratings and lag-compensated hits. No player is the authority.', '适用于竞技游戏：你的 server/match.js 在平台上以固定帧率运行，带匹配、评分与延迟补偿的命中判定。没有任何玩家拥有裁决权。'), 'GCP.match.find · server/match.js'],
                ...(s.social_enabled !== false ? [[t('Friends and invites', '好友与邀请'), t('Players invite their platform friends into a private lobby or room from inside the game, and friends see what they play. No typed room codes.', '玩家可在游戏内邀请平台好友进入私人大厅或房间，好友也能看到他们在玩什么。无需输入房间码。'), 'GCP.friends · GCP.presence · GCP.launch.join'] as [string, string, string]] : []),
                [t('Server code', '服务端代码'), t('Optional server/index.js runs on the platform in a sandbox of its own, for checks players must not be able to tamper with.', '可选的 server/index.js 在平台上的独立沙箱中运行，用于玩家无法篡改的校验。'), 'GCP.server(path) · env.store'],
                [t('Display and devices', '显示与设备'), t('Fullscreen inside the frame and on iPhone, orientation lock, touch detection and declared requirements.', '框架内及 iPhone 上的全屏、屏幕方向锁定、触屏检测与声明的兼容性要求。'), 'GCP.fullscreen() · GCP.display · compatibility'],
                [t('Verification', '验证'), t('A real browser plays every preview, and can run your own play-through and a two-player check.', '真实浏览器会试玩每个预览，并可运行你自己的通关脚本和双人检查。'), 'GCP.test.onPlaythrough · GCP.test.onTwoPlayers'],
                ...(s.preview_bots_enabled !== false ? [[t('Test bots', '测试机器人'), t('Bot players join your preview over the real network path, as friends you can invite too. Every online game ships a server/bot.js: the platform does the connecting, matchmaking and invites, your game does its own logic.', '机器人玩家通过真实的网络路径加入你的预览，也能作为好友被你邀请。每款联网游戏都要附带 server/bot.js：连接、匹配与邀请由平台负责，游戏自身的逻辑由你的游戏负责。'), 'preview_bots · server/bot.js'] as [string, string, string]] : []),
                [t('Selling', '销售'), t('One-time prices, limited-time sales and free trials, with checkout run by the platform. HearthCade is for individual creators only: free games need no payout or tax setup, and for paid games players buy from the platform and you withdraw your share of each sale to your own personal payout account. The game itself never takes payments.', '一次性定价、限时特价与免费试玩，结账流程由平台运行。HearthCade 仅面向个人创作者：免费游戏无需填写收款或税务资料；付费游戏由玩家向平台购买，你从每笔销售中获得分成并提现到本人名下的个人收款账户。游戏本身从不收款。'), 'update_project'],
                [t('Achievements', '成就'), t('Declare achievements in gcp.json and unlock them from the game, or let a player stat reach a goal. Players see them on the game page with how rare each one is.', '在 gcp.json 中声明成就，由游戏解锁，或在玩家统计达到目标时自动解锁。玩家可在游戏页面看到成就及其稀有度。'), 'GCP.achievements'],
                [t('Analytics', '数据分析'), t('Players online, sessions, play time, devices, browsers, sales and the errors real players hit.', '在线玩家、游玩次数、时长、设备、浏览器、销量以及真实玩家遇到的错误。'), 'get_stats'],
              ] as [string, string, string][]).map(([title, text, reach]) => (
                <div key={reach}>
                  <span><b>{title}</b><small>{text}</small></span>
                  <span className="r hc-code">{reach.split(' · ').map((r) => <span key={r}>{r}</span>)}</span>
                </div>
              ))}
            </div>
          </div>
          <p>{t('Not provided: AI models for games, in-game purchases, chat channels inside games, push notifications, and secrets for server code. The services guide says what to use instead.', '不提供：供游戏使用的 AI 模型、游戏内购买、游戏内聊天频道、推送通知，以及服务端代码的密钥。服务指南说明了替代做法。')}</p>
          <p><Link className="hc-link" to="/docs/guide/services">{t('Read the services guide', '阅读服务指南')} →</Link> · <Link className="hc-link" to="/docs/guide/standards">{t('Read the game standards', '阅读游戏标准')} →</Link></p>
        </section>

        <section id="storage" className="hc-col gap-4">
          <h2>{t('Game storage', '游戏存储空间')}</h2>
          <p>{t('Each game has {size} of storage for all its files together (one file at most {file}). Uploads that would go over it are refused, and a version over it cannot be deployed or published. Your agent sees how much is used in every answer and tells you as it fills up.', '每款游戏的全部文件共享 {size} 的存储空间（单个文件最大 {file}）。超出空间的上传会被拒绝，超出空间的版本无法部署或发布。你的智能体在每次回复中都能看到已用空间，并会在快满时告诉你。', { size: bytes(Number(s.bundle_max_bytes)), file: bytes(Number(s.file_max_bytes)) })}</p>
          <Ticks items={[
            t('Generate it: meshes, terrain, textures, sound and music built from code at boot cost kilobytes, not megabytes.', '程序化生成：启动时用代码生成网格、地形、纹理、音效与音乐，只占几 KB，而不是几 MB。'),
            t('Load it at run time: large or optional content can live on your own host and be fetched while the game runs. Any HTTPS host that sends CORS headers works.', '运行时加载：大型或可选内容可以放在你自己的服务器上，在游戏运行时下载。任何发送 CORS 头的 HTTPS 服务器都可以。'),
            t('Compress what ships: Draco or Meshopt models, KTX2 or WebP textures, Opus or OGG audio. Three.js and the platform modules are hosted for you and do not count.', '压缩要打包的资源：Draco 或 Meshopt 模型、KTX2 或 WebP 纹理、Opus 或 OGG 音频。Three.js 与平台模块由平台托管，不占用空间。'),
            ...(s.storage_requests_open ? [t('Need more? Your agent can ask for up to {size} for one game, with a reason. The platform reviews each request.', '还不够？你的智能体可以说明原因，为单款游戏申请最多 {size}。平台会审核每个申请。', { size: bytes(Number(s.storage_max_bytes)) })] : []),
          ]} />
          <p><Link className="hc-link" to="/docs/guide/storage">{t('Read the storage guide', '阅读存储空间指南')} →</Link></p>
        </section>

        <section id="money" className="hc-col gap-4">
          <h2>{t('Pricing and selling', '费用与销售')}</h2>
          <Ticks items={[
            t('Free games, the console and the Workbench are free for everyone — no creator license required.', '免费游戏、控制台和工作台对所有人免费开放——无需创作者许可。'),
            t('A one-time creator license ({term} for {len}, or {life} for lifetime access) unlocks selling paid games, paid build skills, promotions (limited-time sales, free trials, discount codes, keys and bundles), earnings and payouts, the creator AI assistant, inviting team members and hosting jams and festivals.', '一次性创作者许可（{term} 有效 {len}，或 {life} 永久有效）可解锁出售付费游戏、出售构建技能、促销活动（限时特价、免费试玩、折扣码、激活码与合集）、收益与提现、创作者 AI 助手、邀请团队成员以及主办游戏创作节与游戏节。', { term: price(s.license_term_cents), len: termLength(s.license_term_days), life: price(s.license_lifetime_cents) }),
            t('If a time-limited license ends, free games and the Workbench keep working, existing earnings can still be withdrawn, and live games stay live.', '如果限时许可到期，免费游戏和工作台仍可正常使用，已有收益仍可提现，已上线的游戏也会继续保持在线。'),
            releaseTerms(s),
            t('Game jam entries must be free games while the jam is open and during voting; once voting ends, you may set a price with a creator license.', '游戏创作节参赛作品在活动开放和投票期间必须是免费游戏；投票结束后，拥有创作者许可即可为其定价。'),
            ...(s.paid_games_enabled ? [
              t('Publish free, or with a creator license set a price and sell right away — HearthCade is strictly for individual natural-person creators (solo or collaborating on a project), never companies or businesses. Players buy from the platform, your earnings accumulate under Sales, and you add your personal payout details, tax form, identity check and personal payout account when you are ready to withdraw.', '可以免费发布，也可凭创作者许可立即定价并出售。HearthCade 仅面向个人自然人创作者（可单人或邀请协作成员），不支持企业或公司账户。玩家向平台购买，你的收益会累积在“销售”页；准备提现时，再填写本人个人打款资料、完成税表与身份核验并绑定本人个人收款账户即可。'),
              gameCommission(s),
              ...(s.sales_enabled ? [t('Run a limited-time sale for up to {days} days, at least {pct}% off. The store shows the regular price struck through.', '可举办最长 {days} 天、至少 {pct}% 折扣的限时特价。商店会显示被划掉的原价。', { days: Number(s.sale_max_days ?? 30), pct: Number(s.sale_min_percent_off ?? 10) })] : []),
              ...(Number(s.refund_window_hours ?? 24) > 0 ? [t('Buyers can refund a game themselves within {hours} hours if they played it for less than {minutes} minutes. A refund takes back your share of that sale.', '买家在 {hours} 小时内且游玩不足 {minutes} 分钟时，可自行为游戏退款。退款会扣回你在该笔销售中的分成。', { hours: Number(s.refund_window_hours ?? 24), minutes: Number(s.refund_max_play_minutes ?? 15) })] : []),
              ...(s.paid_skills_enabled !== false ? [t('Or sell the build skill with a creator license: the game keeps the standard cut, and the platform keeps {pct}% of each skill sale. Skill sales are final: build skills are non-refundable.', '也可凭创作者许可出售构建技能：游戏按标准比例分成，平台从每笔技能销售中收取 {pct}%。技能销售为最终交易：构建技能不可退款。', { pct: Number(s.skill_fee_percent ?? 5) })] : []),
            ] : []),
          ]} />
        </section>

        <section id="team" className="hc-col gap-4">
          <h2>{t('Teams and permissions', '团队与权限')}</h2>
          <Ticks items={[
            t('One game is one project with one team. The owner (who created it) and admins the owner names may do everything; every other member has none, read only or edit in each area: development, store and community, buyer messages, data, pricing and promotions, finance. Two switches add merging into main and publishing. Read only never changes anything.', '一个游戏就是一个项目、一个团队。所有者（创建项目的人）和所有者任命的管理员可以做所有事；其他成员在每个功能区是“无 / 只读 / 可改”之一：开发、商店与社区、买家留言、数据、定价与促销、财务。另有“可合并到 main”和“可发布上线”两个开关。只读在任何功能区都不能改任何东西。'),
            t('Inviting team members requires a creator license on the project owner\'s account. Invite people who already have an account, by the email they sign in with. The Developer, Operations, Support and Data only buttons only fill the grid in; nothing is saved as a role. Members need no creator license, and the project stays in their project list once they join.', '邀请团队成员需要项目所有者账户拥有创作者许可。填写对方登录所用的邮箱即可邀请已有账户的人。“开发、运营、客服、只看数据”几个按钮只是帮忙勾选权限，不保存为角色。成员不需要创作者许可，加入后项目会一直留在他的项目列表里。'),
            t('Only the owner names admins, gives finance edit, confirms payout or tax changes, signs tax forms and deletes the project. Projects are never transferred.', '只有所有者能任命管理员、给出财务“可改”、确认收款或税务改动、签署税表、删除项目。项目不支持转让。'),
            t('All accounts on HearthCade are individual natural persons (company and business accounts are not supported). The individual project owner is always the payee and withdraws to a personal payout account in their own legal name: the platform never pays members. A member\'s change to the payout account or tax details takes effect only after the owner confirms it. Each project keeps its own ledger beside the owner\'s total, and a project\'s finance member sees only that project.', 'HearthCade 上的所有账户均为个人自然人账户（不支持企业或公司账户）。收款人永远是个人项目所有者本人，仅支持提现到本人法定姓名下的个人收款账户，平台从不向成员付款。成员修改收款账户或税务资料，要所有者确认后才生效。每个项目有独立账目，所有者另有总余额；一个项目的财务成员只能看到这个项目。'),
            t('The owner, admins, and members with both buyer messages edit and finance edit refund directly; anyone else with buyer messages edit asks for a refund.', '所有者、管理员，以及同时有买家留言和财务“可改”权限的成员可以直接退款；其他有买家留言“可改”的成员只能提交退款申请。'),
            t('Every signed-in account can use the workbench for their own free games and any projects they are invited to. The creator assistant is for licensed creators.', '每个已登录账户都可以在工作台开发自己的免费游戏以及受邀参与的项目。创作助手仅限持有创作者许可的用户使用。'),
          ]} />
          <p><Link className="hc-link" to="/docs/guide/team">{t('Read the teams and permissions guide', '阅读团队与权限指南')} →</Link></p>
        </section>
      </article>

    </div>
  );
}

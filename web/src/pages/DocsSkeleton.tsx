import { t } from '../lib';
import { Ticks } from '../ui';
import { Skeleton, SkText } from '../ui/skeleton';
import { ConnectChoice } from './Creators';

export function docsGroups(): { cap: string; items: [string, string][] }[] {
  return [
    {
      cap: t('Start', '开始'),
      items: [
        ['connect', t('Connect your agent', '连接智能体')],
        ['prompt', t('Your first prompt', '第一句指令')],
        ['rules', t('The rules', '规则')],
      ],
    },
    {
      cap: t('Build & ship', '接入与发布'),
      items: [
        ['engines', t('Game engines', '游戏引擎')],
        ['cli', t('Command line', '命令行')],
        ['features', t('What every game gets', '每款游戏自带的能力')],
        ['progress', t('Player progress', '玩家进度')],
        ['metadata', t('Game metadata', '游戏元数据')],
        ['services', t('Platform services', '平台服务')],
        ['storage', t('Game storage', '游戏存储空间')],
      ],
    },
    { cap: t('Selling', '售卖'), items: [['money', t('Pricing and selling', '费用与销售')]] },
    { cap: t('Teams', '团队'), items: [['team', t('Teams and permissions', '团队与权限')]] },
  ];
}

export function DocsSkeleton() {
  const groups = docsGroups();
  const active = location.hash.slice(1) || 'connect';
  return (
    <Skeleton className="ap-docs">
      <nav aria-label={t('Docs', '文档')}>
        <div className="ap-doc-links">
          {groups.map(({ cap, items }) => (
            <div key={cap}>
              <div className="cap">{cap}</div>
              {items.map(([id, label]) => <a key={id} href={`#${id}`} aria-current={active === id ? 'page' : undefined}>{label}</a>)}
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
          <div className="ap-panel"><ConnectChoice pending /></div>
          <h3>{t('Agent teams in the workbench', '工作台中的智能体团队')}</h3>
          <p>{t('The workbench is not just a line to one agent. It has its own orchestration layer: agents you start in the same game folder form a team, and the workbench coordinates them.', '工作台不只是连到一个智能体。它有自己的编排层：在同一个游戏文件夹中启动的智能体组成一个团队，由工作台协调。')}</p>
          <SkText lines={4} />
        </section>
      </article>
    </Skeleton>
  );
}

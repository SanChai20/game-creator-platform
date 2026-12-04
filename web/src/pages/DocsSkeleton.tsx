import { t } from '../lib';
import { Badge, Icon } from '../ui';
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
    { cap: t('Selling', '售卖'), items: [['money', t('Pricing and payouts', '费用与收益')]] },
  ];
}

export function DocsSkeleton() {
  const groups = docsGroups();
  const active = location.hash.slice(1) || 'connect';
  return (
    <Skeleton className="ap-docs">
      <nav aria-label={t('Docs', '文档')}>
        <div className="hc-search">
          <Icon kind="search" />
          <input className="hc-input" type="search" placeholder={t('Search docs', '搜索文档')} aria-label={t('Search docs', '搜索文档')} disabled />
        </div>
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
        <Badge tone="accent" style={{ width: 'max-content' }}>{t('Docs', '文档')}</Badge>
        <h1>{t('Make a game here', '在这里发布游戏')}</h1>
        <p>{t('Everything you need to go from a connected agent to a live web game.', '从连接智能体到网页游戏上线，你需要知道的一切。')}</p>
        <section id="connect" className="hc-col" style={{ gap: 14 }}>
          <h2>{t('Connect your agent', '连接你的智能体')}</h2>
          <SkText lines={4} />
          <div className="ap-panel"><ConnectChoice pending /></div>
          <SkText lines={4} />
        </section>
      </article>
      <aside className="toc">
        <b>{t('On this page', '本页')}</b>
        {groups.flatMap(({ items }) => items).map(([id, label]) => <a key={id} href={`#${id}`} className={active === id ? 'on' : undefined}>{label}</a>)}
      </aside>
    </Skeleton>
  );
}

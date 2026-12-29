// HearthCade 2027 · Key Colour Play Storefront (`hearthcade.com/`)
// One loud thing per screen: key-coloured Stage + Picks switcher, Continue playing,
// Trending rail, Editor picks posters, Rankings, Mood/Category plates, Events, New arrivals, Queue.
import { useEffect, useState } from 'react';
import { api, Fail, t, useApp, useData, type GameCard } from '../lib';
import { Button, keyStyle } from '../ui';
import { Skeleton } from '../ui/skeleton';
import { SkPosterRail, SkShelf, SkSpotlight, SkTabbedLists, SkTiles } from '../skeletons';
import { ContinueRow } from '../continue';
import { ComingSoonShelf } from '../wishlist-ui';
import { ForYouShelf } from '../foryou-ui';
import { JamShelf } from '../jam-ui';
import { StaffLists } from '../collection-ui';
import { ChallengesCard } from '../challenge-ui';
import { Cartridges, lastVisit, PosterRail, QueueBand, Shelf, Since, TabbedLists, type Genre, type StoreStats } from '../store';
import { ShowcaseFan } from '../showcase-fan';
import { ShowcaseToys } from '../showcase-toys';
import { siteUrl, isDefaultTagline } from '../site';

interface HomeData {
  stats: StoreStats;
  shelves: {
    picks?: GameCard[];
    trending: GameCard[];
    playing: GameCard[];
    new: GameCard[];
    new_shelf?: GameCard[];
    top: GameCard[];
    free: GameCard[];
    sale?: GameCard[];
  };
  genres: Genre[];
}

export function Home() {
  const { config, user } = useApp();
  const { data, error, loading, reload } = useData<HomeData>('/home');
  const [since] = useState(() => lastVisit()), [newCount, setNewCount] = useState(0);
  useEffect(() => {
    if (since) api<{ total: number }>(`/games?since=${since}&limit=1&facets=0`).then((r) => setNewCount(r.total), () => {});
  }, [since]);

  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <HomeSkeleton />;
  const d = data!, sh = d.shelves;

  if (!d.stats.games) {
    const heroTagline = isDefaultTagline(config.settings.tagline as string | undefined)
      ? t('Instant web games by indie creators — click and play.', '点开即玩，独立创作者的轻量网页游戏')
      : config.settings.tagline;
    return (
      <>
        <section className="pl-stage" style={keyStyle('hearthcade')}>
          <div className="copy">
            <div className="kicker"><span>{config.settings.brand_name}</span></div>
            <h1 className="hc-display">{heroTagline}</h1>
            <p>{t('Web games built by individual creators — with an AI agent, the CLI, or a web engine export. The shelves are empty for now. Yours could be the first.', '由个人创作者打造的网页游戏——可用 AI 智能体、命令行或引擎网页导出发布。货架暂时还空着，第一款可以是你的。')}</p>
            <div className="acts">
              <Button href={siteUrl('creator', '/')} variant="onkey" size="lg">{t('Make the first game', '创作第一款游戏')}</Button>
            </div>
          </div>
        </section>
        <ComingSoonShelf />
      </>
    );
  }

  const spot = (() => {
    const base = (sh.picks?.length || 0) >= 2 ? sh.picks! : sh.trending;
    const merged = [...base, ...sh.trending, ...sh.top, ...sh.new];
    const seen = new Set<string>();
    const out: GameCard[] = [];
    for (const g of merged) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      out.push(g);
      if (out.length >= 9) break;
    }
    return out;
  })();
  const more = sh.trending.filter((g) => !spot.slice(0, 5).some((x) => x.id === g.id));
  const hasTop = sh.top.length > 0;
  const featuredRail = (hasTop ? sh.top : sh.trending).slice(0, 6);
  const pool = [...sh.trending, ...sh.new, ...sh.top].filter((g, i, a) => a.findIndex((x) => x.id === g.id) === i);

  return (
    <>
      <ShowcaseFan games={spot} stats={d.stats} />

      {user ? <ContinueRow /> : <Since newCount={newCount} since={since} recent />}
      {user && newCount > 0 && <Since newCount={newCount} since={since} recent={false} />}

      <Shelf
        title={t('Trending this week', '本周热门')}
        note={t('Ordered by play time over the last 7 days', '按过去 7 天的游玩时长排序')}
        to="/browse"
        games={more.length >= 4 ? more : sh.trending}
      />

      {!!sh.sale?.length && (
        <Shelf title={t('On sale', '限时特价')} to="/browse?price=sale" games={sh.sale} />
      )}

      <PosterRail
        title={hasTop ? t('Top rated', '好评榜') : t('Popular games', '热门游戏')}
        to={hasTop ? '/browse?sort=top' : '/browse'}
        games={featuredRail}
      />

      <TabbedLists
        title={t('Charts', '排行榜')}
        tabs={[
          { key: 'trending', label: t('Hot', '热玩'), to: '/browse', games: sh.trending },
          { key: 'new', label: t('New', '新品'), to: '/browse?sort=new', games: sh.new },
          { key: 'top', label: t('Top rated', '好评'), to: '/browse?sort=top', games: sh.top },
          { key: 'free', label: t('Free', '免费'), to: '/browse?price=free', games: sh.free },
        ]}
      />

      <Cartridges list={d.genres} title={t('Browse by mood', '按心情找')} max={6} />

      <JamShelf />
      <ChallengesCard />
      <ForYouShelf />
      <ComingSoonShelf />
      <StaffLists />

      {!!sh.playing.length && (
        <Shelf live title={t('Playing right now', '正在热玩')} to="/browse?sort=playing" games={sh.playing} />
      )}

      <Shelf
        title={t('Just released', '刚上线')}
        to="/browse?sort=new"
        games={sh.new_shelf?.length ? sh.new_shelf : sh.new}
        freshSince={since}
      />

      <QueueBand pool={pool} />

      <ShowcaseToys />
    </>
  );
}

export const HomeSkeleton = () => (
  <Skeleton className="pl-loading-sections">
    <SkSpotlight />
    <SkShelf bare title={t('Trending this week', '本周热门')} note={1} />
    <SkPosterRail title={t('Top rated', '好评榜')} />
    <SkTabbedLists title={t('Charts', '排行榜')} tabs={[t('Hot', '热玩'), t('New', '新品'), t('Top rated', '好评'), t('Free', '免费')]} />
    <section className="pl-sec">
      <div className="pl-head"><h2 className="hc-display">{t('Browse by mood', '按心情找')}</h2></div>
      <SkTiles n={6} />
    </section>
    <SkShelf bare title={t('Just released', '刚上线')} />
  </Skeleton>
);

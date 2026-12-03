// HearthCade 2027 · Key Colour Play Storefront (`hearthcade.com/`)
// One loud thing per screen: key-coloured Stage + Picks switcher, Continue playing,
// Trending rail, Editor picks posters, Rankings, Mood/Category plates, Events, New arrivals, Queue.
import { useEffect, useState } from 'react';
import { api, Fail, t, useApp, useData, type GameCard } from '../lib';
import { Button, keyStyle } from '../ui';
import { Skeleton, Sk, SkT } from '../ui/skeleton';
import { ContinueRow } from '../continue';
import { ComingSoonShelf } from '../wishlist-ui';
import { ForYouShelf } from '../foryou-ui';
import { JamShelf } from '../jam-ui';
import { StaffLists } from '../collection-ui';
import { ChallengesCard } from '../challenge-ui';
import { Cartridges, lastVisit, PosterRail, QueueBand, Shelf, Since, Spotlight, TabbedLists, type Genre, type StoreStats } from '../store';
import { siteUrl } from '../site';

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
    return (
      <>
        <section className="pl-stage" style={keyStyle('hearthcade')}>
          <div className="copy">
            <div className="kicker"><span>{config.settings.brand_name}</span></div>
            <h1 className="hc-display">{config.settings.tagline}</h1>
            <p>{t('Web games built by people with their own AI agents. The shelves are empty for now. Yours could be the first.', '由创作者与自己的 AI 智能体共同打造的网页游戏。货架暂时还空着，第一款可以是你的。')}</p>
            <div className="acts">
              <Button href={siteUrl('creator', '/')} variant="onkey" size="lg">{t('Make the first game', '创作第一款游戏')}</Button>
            </div>
          </div>
        </section>
        <ComingSoonShelf />
      </>
    );
  }

  const spot = (sh.picks?.length || 0) >= 2 ? sh.picks! : sh.trending.slice(0, 5);
  const more = sh.trending.filter((g) => !spot.some((x) => x.id === g.id));
  const editors = (sh.top.length ? sh.top : sh.trending).slice(0, 6);
  const pool = [...sh.trending, ...sh.new, ...sh.top].filter((g, i, a) => a.findIndex((x) => x.id === g.id) === i);

  return (
    <>
      <Spotlight games={spot} stats={d.stats} />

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

      <PosterRail title={t('Editor picks', '编辑精选')} to="/browse?sort=top" games={editors} />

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
    </>
  );
}

export const HomeSkeleton = () => (
  <Skeleton className="pl-main">
    <div>
      <Sk w="100%" h={520} style={{ borderRadius: 'var(--r-2xl)' }} />
      <div className="pl-picks" style={{ marginTop: 12 }}>
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="pl-pick" aria-hidden="true">
            <Sk w={76} h={48} style={{ borderRadius: 12 }} />
            <span><SkT w={90} /><br /><SkT w={64} /></span>
          </div>
        ))}
      </div>
    </div>
    <section className="pl-sec">
      <div className="pl-head"><SkT w={220} /></div>
      <div className="pl-rail">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="pl-card">
            <Sk className="hc-cover" w="100%" h={200} />
            <SkT w="70%" />
          </div>
        ))}
      </div>
    </section>
  </Skeleton>
);

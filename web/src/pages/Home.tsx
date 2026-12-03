// The store front. One request (/api/home) brings the featured picks, the lists, the categories and the key numbers,
// so the page is the same size whether the catalogue holds ten games or fifty thousand. The full catalogue, with
// filters and numbered pages, is the browse page; every category has its own page under /c/.
import { useEffect, useState } from 'react';
import { api, Fail, t, useApp, useData, type GameCard } from '../lib';
import { Button, CelScene, Eyebrow } from '../ui';
import { SkSectionHead, SkSpotlight, SkTabbedLists } from '../skeletons';
import { Skeleton, SkT } from '../ui/skeleton';
import { ContinueRow } from '../continue';
import { ComingSoonShelf } from '../wishlist-ui';
import { ForYouShelf } from '../foryou-ui';
import { JamShelf } from '../jam-ui';
import { StaffLists } from '../collection-ui';
import { ChallengesCard } from '../challenge-ui';
import { Cartridges, lastVisit, QueueBand, Shelf, Since, Spotlight, Stats, TabbedLists, type Genre, type StoreStats } from '../store';

interface HomeData { stats: StoreStats; shelves: { picks?: GameCard[]; trending: GameCard[]; playing: GameCard[]; new: GameCard[]; new_shelf?: GameCard[]; top: GameCard[]; free: GameCard[]; sale?: GameCard[] }; genres: Genre[] }

export function Home() {
  const { config, user } = useApp();
  const { data, error, loading, reload } = useData<HomeData>('/home');
  const [since] = useState(() => lastVisit()), [newCount, setNewCount] = useState(0);
  useEffect(() => { if (since) api<{ total: number }>(`/games?since=${since}&limit=1&facets=0`).then((r) => setNewCount(r.total), () => {}); }, [since]);

  if (error && !data) return <div className="wrap page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <HomeSkeleton />;
  const d = data!, sh = d.shelves;

  if (!d.stats.games) return (
    <div className="wrap"><section className="lead ink solo">
      <CelScene seed={1} />
      <div className="lead-in">
        <Eyebrow tone="accent">{config.settings.brand_name}</Eyebrow>
        <h1>{config.settings.tagline}</h1>
        <p>{t('Web games built by people with their own AI agents. The shelves are empty for now. Yours could be the first.', '由创作者与自己的 AI 智能体共同打造的网页游戏。货架暂时还空着，第一款可以是你的。')}</p>
        <div className="row wrapx lead-actions"><Button to="/create" variant="primary" size="lg">{t('Make the first game', '创作第一款游戏')}</Button></div>
      </div>
    </section><ComingSoonShelf /></div>
  );

  // the carousel shows today's picks (chosen each day by the platform); before the first day's are chosen, the top of
  // trending. The trending lists carry on with what the carousel does not show.
  const spot = (sh.picks?.length || 0) >= 2 ? sh.picks! : sh.trending.slice(0, 6), more = sh.trending.filter((g) => !spot.some((x) => x.id === g.id));
  const pool = [...sh.trending, ...sh.new, ...sh.top].filter((g, i, a) => a.findIndex((x) => x.id === g.id) === i);
  return (
    <div className="store">
      <div className="wrap">
        <header className="store-top">
          <StoreIntro />
        </header>
      </div>
      <Spotlight games={spot} stats={d.stats} />
      <div className="wrap">
        {/* signed in: the account's own Continue row (every device); signed out, or nothing played yet: this browser's */}
        {user && <ContinueRow />}
        <Since newCount={newCount} since={since} recent={!user} />
        {/* games announced before release, most wished for first (src/wishlist.js): high on the page, so an announced
            game is seen before its release */}
        <ComingSoonShelf />
        <Cartridges list={d.genres} compact max={6} />
      </div>
      {/* Full-bleed Obsidian Gallery Band: charts, recommendations, jams & curated staff lists */}
      <section className="band-ink ink">
        <div className="wrap">
          <div className="home-pair home-lists">
            <TabbedLists title={NOTEWORTHY()} tabs={[
              { key: 'trending', label: t('Trending', '热门'), to: '/browse', games: more.length >= 5 ? more : sh.trending },
              { key: 'new', label: t('New releases', '新品'), to: '/browse?sort=new', games: sh.new },
              { key: 'top', label: t('Top rated', '好评'), to: '/browse?sort=top', games: sh.top },
              { key: 'free', label: t('Free', '免费'), to: '/browse?price=free', games: sh.free },
            ]} />
            <ForYouShelf />
          </div>
          {/* today's daily challenge and the week's shared goal (src/challenges.js) */}
          <ChallengesCard />
          {/* the platform's jam or festival that is on now (src/jams.js) */}
          <JamShelf />
          {/* lists of games the staff put together (src/collections.js) */}
          <StaffLists />
        </div>
      </section>
      <div className="wrap">
        {/* short lists in pairs: on sale, playing now, this week's trending and the New shelf (src/store-quality.ts) */}
        <div className="home-quad">
          {!!sh.sale?.length && <Shelf list title={t('On sale', '限时特价')} to="/browse?price=sale" games={sh.sale} />}
          <Shelf list live title={t('Playing right now', '正在热玩')} to="/browse?sort=playing" games={sh.playing} />
          <Shelf list rank title={t('Trending this week', '本周热门')} to="/browse" games={sh.trending} />
          {!!sh.new_shelf?.length && <Shelf list title={t('New arrivals', '新上架')} to="/browse?shelf=new" games={sh.new_shelf} freshSince={since} />}
        </div>
        <QueueBand pool={pool} />
      </div>
    </div>
  );
}

const NOTEWORTHY = () => t('New and noteworthy', '新鲜热门');
const StoreIntro = () => (
  <div className="store-intro ts-enter">
    <h1>{t('Web games made by creators', '创作者与 AI 智能体')} <span className="hl">{t('and their AI agents', '打造的网页游戏')}</span></h1>
    <p>{t('Every one runs in your browser. Nothing to install, nothing to wait for.', '每一款都在浏览器里运行，无需安装，即点即玩。')}</p>
  </div>
);

/** The front page while /api/home is on its way: the same intro and key numbers, the carousel, the categories, the
 *  tabbed lists, the paired short lists and the queue, in the order and size the loaded page has them. */
export const HomeSkeleton = () => (
  <Skeleton className="store">
    <div className="wrap"><header className="store-top"><StoreIntro /></header></div>
    <SkSpotlight />
    <div className="wrap">
      <section className="carts compact"><SkSectionHead title={t('Browse by category', '按分类浏览')} all={t('All categories', '全部分类')} /><div className="cat-tiles">{Array.from({ length: 6 }, (_, i) => <span key={i} className="cat-tile surface"><span className="cat-tile-art sk" /><span className="cat-tile-foot"><span className="cat-pill-dot" aria-hidden="true" /><b><SkT w={56} /></b></span></span>)}</div></section>
    </div>
    <section className="band-ink ink"><div className="wrap"><SkTabbedLists title={NOTEWORTHY()} tabs={[t('Trending', '热门'), t('New releases', '新品'), t('Top rated', '好评'), t('Free', '免费')]} more={t('See more', '查看更多')} /></div></section>
    <div className="wrap">
      <div className="home-quad">
        {[t('Playing right now', '正在热玩'), t('Trending this week', '本周热门')].map((title) => (
          <section key={title} className="shelf mini"><SkSectionHead title={title} all={t('See all', '查看全部')} /><div className="mini-list surface">{Array.from({ length: 4 }, (_, i) => <span key={i} className="mini-row"><span className="thumb sk" /><span className="grow"><b><SkT w={110} /></b><small><SkT w={70} /></small></span></span>)}</div></section>
        ))}
      </div>
      <div className="qband surface" aria-hidden="true">
        <span className="qband-fan">{[0, 1, 2].map((k) => <span key={k} className={'q' + k} />)}</span>
        <span className="grow"><span className="eyebrow sig">{t('Your discovery queue', '你的探索队列')}</span><b><SkT w="min(420px, 80%)" /></b><small>{t('One at a time, with the facts that matter. Skip what you do not fancy.', '一次一款，只看重点，不喜欢就跳过。')}</small></span>
        <span className="btn btn-primary">{t('Start the queue', '开始探索')} <em>→</em></span>
      </div>
    </div>
  </Skeleton>
);

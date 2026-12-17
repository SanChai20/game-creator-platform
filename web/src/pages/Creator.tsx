// HearthCade 2027 · Key Colour Creator public profile (`/creator/:id`)
import { useEffect, useRef, useState } from 'react';
import { api, Fail, GameTile, getLang, num, t, useData, Verdict, type GameCard } from '../lib';
import { Button, EmptyState, Icon, keyColorFor, keyStyle, wordFit, ListPager, Notice, Segmented, setDocumentKeyColor } from '../ui';
import { Skeleton, Sk, SkBtn, SkT } from '../ui/skeleton';
import { SkGrid, SkSectionHead } from '../skeletons';
import { SectionHead } from '../store';
import { creatorPath, FollowButton } from '../follow';
import { JamBadgesList, type JamBadge } from '../jam-badges';
import { siteUrl } from '../site';
import '../follow.css';

interface Profile {
  creator: { id: string; name: string; joined_at: number; creator_since: number | null; followers: number; games: number; plays: number; playing: number; rating: number | null; rating_count: number; first_release: number | null; latest_release: number | null };
  viewer: { signed_in: boolean; self: boolean; following: boolean };
}
type Sort = 'played' | 'new' | 'top';
const PAGE = 24;
const monthYear = (ms: number | null) => (ms ? new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'long' }).format(new Date(ms)) : '—');

export function Creator({ id }: { id: string }) {
  const { data, error, loading, reload } = useData<Profile>(`/creators/${encodeURIComponent(id)}`);
  const badgesRes = useData<{ badges: JamBadge[] }>(`/creators/${encodeURIComponent(id)}/badges?lang=${encodeURIComponent(getLang())}`);
  const [followers, setFollowers] = useState<number | null>(null), [copied, setCopied] = useState(false);

  useEffect(() => {
    if (data) {
      document.title = t('{name} · Creator', '{name} · 创作者', { name: data.creator.name });
      setDocumentKeyColor(keyColorFor(data.creator.id || data.creator.name));
    }
  }, [data]);

  if (error && !data) {
    return error.status === 404
      ? <EmptyState icon="user" title={t('This creator is not here', '找不到这位创作者')} action={<Button to="/browse" variant="ink">{t('Browse games', '浏览游戏')}</Button>}>{t('The link may be old, or the account may have closed.', '链接可能已失效，或该账户已关闭。')}</EmptyState>
      : <Fail error={error} retry={reload} />;
  }
  if (loading && !data) return <CreatorPageSkeleton />;
  const { creator: c, viewer } = data!, fans = followers ?? c.followers;
  const jamBadges = badgesRes.data?.badges || [];

  const share = async () => {
    const url = location.origin + creatorPath(c.id);
    try {
      if (navigator.share && matchMedia('(pointer: coarse)').matches) await navigator.share({ title: c.name, url });
      else { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    } catch { /* cancelled */ }
  };

  return (
    <>
      <section className="pl-prof" style={keyStyle(c.id || c.name)}>
        <span className="hc-avatar">{Array.from(c.name)[0]?.toUpperCase()}</span>
        <div>
          <span className="hc-badge" style={{ background: 'rgb(0 0 0 / .18)', color: 'inherit', marginBottom: 10 }}>{t('Creator', '创作者')}</span>
          <h1 className="hc-display" title={c.name} style={wordFit(c.name)}>{c.name}</h1>
          <p>{t('Joined {when}', '加入于 {when}', { when: monthYear(c.joined_at) })}</p>
          <div className="nums">
            <div><b>{num(fans)}</b><span>{t('Followers', '关注者')}</span></div>
            <div><b>{num(c.games)}</b><span>{t('Games', '游戏')}</span></div>
            <div><b>{num(c.plays)}</b><span>{t('Plays', '游玩次数')}</span></div>
            {c.rating_count > 0 && <div><b><Verdict g={{ rating: c.rating, rating_count: c.rating_count }} /></b><span>{t('Players say', '玩家评价')}</span></div>}
          </div>
        </div>
        <div className="hc-col" style={{ gap: 10 }}>
          {viewer.self ? (
            <Button variant="onkey" href={siteUrl('creator', '/console')}>{t('Open your console', '打开控制台')}</Button>
          ) : (
            <FollowButton id={c.id} name={c.name} state={viewer.signed_in ? viewer.following : false} size="lg" onChange={(_, n) => setFollowers(n)} />
          )}
          <Button variant="tint" onClick={share} icon={<Icon kind="share" />}>
            {copied ? t('Link copied', '链接已复制') : t('Share', '分享')}
          </Button>
        </div>
      </section>

      {viewer.self && (
        <Notice tone="info" title={t('This is your public profile', '这是你的公开主页')}>
          {t('Players see this page when they tap your name on a game or in the store. Your email is never shown.', '玩家在游戏页或商店中点击你的名字时会看到这个页面。你的邮箱永远不会显示。')}
        </Notice>
      )}

      {jamBadges.length > 0 && (
        <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
          <div className="hc-row" style={{ justifyContent: 'space-between' }}>
            <h2 style={{ fontSize: 'var(--fs-2xl)' }}>{t('Event awards & honors', '活动奖项与荣誉')}</h2>
            <span className="hc-small hc-mute">{num(jamBadges.length)}</span>
          </div>
          <JamBadgesList badges={jamBadges} />
        </section>
      )}

      {!c.games ? (
        <EmptyState
          icon="spark"
          title={viewer.self ? t('Your first game will show up here', '你的第一款游戏会显示在这里') : t('No games live yet', '还没有上线的游戏')}
          action={viewer.self ? <Button href={siteUrl('creator', '/')} variant="ink">{t('Make a game', '创作游戏')}</Button> : undefined}
        >
          {viewer.self
            ? t('Publish a game with your agent and it appears on this page.', '用你的智能体发布一款游戏，它就会出现在这个页面上。')
            : t('Follow {name} and you will hear the moment their first game goes live.', '关注 {name}，他们的第一款游戏上线时你会第一时间知道。', { name: c.name })}
        </EmptyState>
      ) : (
        <AllGames id={c.id} total={c.games} />
      )}
    </>
  );
}

function AllGames({ id, total }: { id: string; total: number }) {
  const [sort, setSort] = useState<Sort>('played'), [page, setPage] = useState(1);
  const [games, setGames] = useState<GameCard[] | null>(null), [totalCount, setTotalCount] = useState(total), [busy, setBusy] = useState(false);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { setPage(1); }, [id, sort]);
  useEffect(() => {
    let live = true; setBusy(true);
    api<{ games: GameCard[]; total?: number }>(`/games?by=${encodeURIComponent(id)}&facets=0&sort=${sort}&limit=${PAGE}&offset=${(page - 1) * PAGE}`)
      .then((r) => { if (live) { setGames(r.games); if (typeof r.total === 'number') setTotalCount(r.total); } }, () => { if (live) setGames([]); })
      .finally(() => live && setBusy(false));
    return () => { live = false; };
  }, [id, sort, page]);
  const go = (p: number) => { setPage(p); ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

  return (
    <section className="pl-sec" ref={ref}>
      <SectionHead title={total === 1 ? t('Their game', 'TA 的游戏') : t('All {n} games', '全部 {n} 款游戏', { n: num(total) })}>
        {total > 1 && (
          <Segmented
            wrap
            label={t('Sort', '排序')}
            value={sort}
            onChange={setSort}
            options={[['played', t('Most played', '最多人玩')], ['new', t('Newest', '最新')], ['top', t('Top rated', '评分最高')]]}
          />
        )}
      </SectionHead>
      {games === null || busy ? (
        <SkGrid n={games?.length || Math.min(total, 6)} />
      ) : (
        <div className="pl-grid">{games.map((g) => <GameTile key={g.id} g={g} />)}</div>
      )}
      <ListPager page={page} total={totalCount} perPage={PAGE} onPage={go} />
    </section>
  );
}

export const CreatorPageSkeleton = () => (
  <Skeleton className="pl-loading-sections">
    <section className="pl-prof" style={{ background: 'var(--surface)', color: 'var(--text)' }}>
      <Sk kind="dot" className="hc-avatar" style={{ background: 'var(--fill-2)' }} />
      <div>
        <span className="hc-badge" style={{ marginBottom: 10 }}>{t('Creator', '创作者')}</span>
        <h1 className="hc-display"><SkT w="min(240px, 70%)" /></h1>
        <p><SkT w={148} /></p>
        <div className="nums">
          {[t('Followers', '关注者'), t('Games', '游戏'), t('Plays', '游玩次数')].map((label) => <div key={label}><b><SkT w={48} /></b><span>{label}</span></div>)}
        </div>
      </div>
      <div className="hc-col" style={{ gap: 10 }}><SkBtn size="lg" w={130} /><SkBtn w={130} /></div>
    </section>
    <section className="pl-sec"><SkSectionHead /><SkGrid n={6} /></section>
  </Skeleton>
);

// HearthCade 2027 · Key Colour Discovery Queue
// Shows one unseen game at a time on a full Key Colour .pl-stage card that recolours `:root --key` as you step.
import { useEffect, useState, type CSSProperties } from 'react';
import { api, blurb, shown, count, CoverImg, MatureTag, genreName, Link, markSeen, navigate, num, price, resetSeen, seenGames, t, Verdict, type GameCard } from '../lib';
import { Button, EmptyState, Icon, keyColorFor, keyStyle, setDocumentKeyColor } from '../ui';
import { Sk, Skeleton, SkT } from '../ui/skeleton';

export function Queue() {
  const [pool, setPool] = useState<GameCard[] | null>(null), [i, setI] = useState(0), [round, setRound] = useState(0);

  useEffect(() => {
    Promise.all([
      api<{ games: GameCard[] }>('/games?sort=trending&limit=60&facets=0'),
      api<{ games: GameCard[] }>('/games?sort=new&limit=30&facets=0'),
      api<{ games: GameCard[] }>('/games?sort=top&limit=30&facets=0'),
    ]).then((rs) => {
      const seen = new Set(seenGames());
      const all = rs.flatMap((r) => r.games).filter((g, k, a) => a.findIndex((x) => x.id === g.id) === k);
      setPool(all.filter((g) => !seen.has(g.slug)).slice(0, 12));
      setI(0);
    }, () => setPool([]));
  }, [round]);

  const g = pool?.[i] ? shown(pool[i]) : undefined;

  useEffect(() => {
    if (g) setDocumentKeyColor(keyColorFor(g.slug));
  }, [g?.slug]); // eslint-disable-line react-hooks/exhaustive-deps

  const next = () => { if (g) markSeen(g.slug); setI((v) => v + 1); };
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key === 'ArrowRight') next();
      else if (e.key === 'Enter' && g) { markSeen(g.slug); navigate(`/g/${g.slug}`); }
    };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  });

  if (!pool) return <QueueSkeleton />;

  return (
    <>
      <section className="pl-hero">
        <div className="hc-row wrap" style={{ alignItems: 'baseline' }}>
          <h1 className="hc-display">{t('Your discovery queue', '你的探索队列')}</h1>
          {g && <span className="hc-badge hc-badge--solid" style={{ marginLeft: 'auto' }}>{i + 1} / {pool.length}</span>}
        </div>
        <p>{t('Games you have not opened yet, one at a time. Press → to skip or Enter to open.', '一次一款你还没打开过的游戏。按 → 跳过，按 Enter 打开。')}</p>
        {g && (
          <div className="hc-meter" style={{ maxWidth: 420 }}>
            <i style={{ '--w': `${Math.round(((i + 1) / pool.length) * 100)}%`, background: 'var(--key)' } as CSSProperties} />
          </div>
        )}
      </section>

      {g ? (
        <section className="pl-stage" key={g.id} style={keyStyle(g.slug)}>
          <div className="copy">
            <div className="kicker">
              {g.tags.slice(0, 3).map((x) => <span key={x}>{genreName(x)}</span>)}
              <span>{price(g.price_cents)}</span>
            </div>
            <h2 className="hc-display" style={{ fontSize: 'var(--fs-5xl)' }}>{g.title}</h2>
            {blurb(g) && <p>{blurb(g)}</p>}
            <div className="hc-row wrap" style={{ gap: 18, opacity: 0.9, fontWeight: 600 }}>
              <span>{g.author}</span>
              <span>{count(g.plays, 'play', 'plays', '次游玩')}</span>
              <Verdict g={g} />
            </div>
            <div className="acts">
              <Button variant="onkey" size="lg" to={`/g/${g.slug}`} onClick={() => markSeen(g.slug)} icon={<Icon kind="play" />}>
                {g.price_cents > 0 ? t('Open the game page', '打开游戏页') : t('Play it', '去玩')}
              </Button>
              <Button variant="tint" size="lg" onClick={next} icon={<Icon kind="arrow" />}>
                {i + 1 < pool.length ? t('Next in queue', '下一款') : t('Finish the queue', '完成')}
              </Button>
            </div>
          </div>
          <Link to={`/g/${g.slug}`} className="art" onClick={() => markSeen(g.slug)} aria-label={g.title}>
            {g.cover ? <CoverImg g={g} src={g.cover} lazy={false} /> : <span className="hc-cover-fallback">{g.title}</span>}
            <MatureTag g={g} />
            {(g.playing ?? 0) > 0 && <span className="live"><i aria-hidden="true" />{num(g.playing ?? 0)} {t('playing now', '人在线')}</span>}
          </Link>
        </section>
      ) : (
        <EmptyState
          icon="spark"
          title={pool.length ? t('That is the queue done', '这一轮看完了') : t('You have seen every pick', '推荐已全部看完')}
          action={
            <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
              <Button variant="ink" to="/browse?sort=new">{t('Browse new releases', '浏览新品')}</Button>
              <Button onClick={() => { if (!pool.length) resetSeen(); setRound((r) => r + 1); }}>
                {pool.length ? t('Get another queue', '再来一轮') : t('Start over', '重新开始')}
              </Button>
            </div>
          }
        >
          {t('New games arrive every day. Come back tomorrow for a fresh queue.', '每天都有新游戏上架，明天再来看看新的队列。')}
        </EmptyState>
      )}
    </>
  );
}

export const QueueSkeleton = () => (
  <Skeleton className="pl-main">
    <section className="pl-hero">
      <SkT w={280} />
      <SkT w={380} />
    </section>
    <Sk w="100%" h={480} style={{ borderRadius: 'var(--r-2xl)' }} />
  </Skeleton>
);

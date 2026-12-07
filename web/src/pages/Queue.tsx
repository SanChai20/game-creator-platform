// HearthCade 2027 · Key Colour Discovery Queue
import { useEffect, useState } from 'react';
import { api, blurb, shown, count, CoverImg, MatureTag, Link, markSeen, navigate, num, price, resetSeen, seenGames, t, type GameCard } from '../lib';
import { seenReady } from '../account-prefs';
import { Button, coverFit, EmptyState, keyColorFor, keyStyle, setDocumentKeyColor } from '../ui';
import { SkGameRow } from '../skeletons';
import { Skeleton, SkBtn, SkT } from '../ui/skeleton';
import { SectionHead } from '../store';

const PER = 20;

export function Queue() {
  const [pool, setPool] = useState<GameCard[] | null>(null), [skipped, setSkipped] = useState<string[]>([]), [round, setRound] = useState(0);

  useEffect(() => {
    Promise.all([
      api<{ games: GameCard[] }>('/games?sort=trending&limit=60&facets=0'),
      api<{ games: GameCard[] }>('/games?sort=new&limit=30&facets=0'),
      api<{ games: GameCard[] }>('/games?sort=top&limit=30&facets=0'),
      seenReady(),   // signed in, the games already shown on another device count too
    ]).then(([trending, fresh, top]) => {
      const seen = new Set(seenGames());
      const all = [trending, fresh, top].flatMap((r) => r.games).filter((g, k, a) => a.findIndex((x) => x.id === g.id) === k);
      setPool(all.filter((g) => !seen.has(g.slug)).slice(0, PER));
      setSkipped([]);
    }, () => setPool([]));
  }, [round]);

  const games = (pool || []).filter((g) => !skipped.includes(g.slug));
  const first = games[0];

  useEffect(() => {
    if (first) setDocumentKeyColor(keyColorFor(first.slug));
  }, [first]);

  const skip = (slug: string) => {
    markSeen(slug);
    setSkipped((items) => items.includes(slug) ? items : [...items, slug]);
  };
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!first || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || (e.target as HTMLElement)?.closest('button, a, input, textarea, select, [contenteditable], [role="dialog"]')) return;
      if (e.key === 'ArrowRight') skip(first.slug);
      else if (e.key === 'Enter') { markSeen(first.slug); navigate(`/g/${first.slug}`); }
    };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  });

  if (!pool) return <QueueSkeleton />;

  return (
    <>
      <QueueHero />

      {games.length ? (
        <section className="pl-sec pl-queue">
          <SectionHead title={t('Up next', '接下来')} extra={<span className="hc-badge" aria-live="polite">{num(games.length)} / {num(pool.length)}</span>} />
          <div className="pl-queue-list">
            {games.map((raw) => {
              const g = shown(raw), to = `/g/${g.slug}`, open = () => markSeen(g.slug);
              return (
                <article className="pl-lrow" key={g.id} style={keyStyle(g.slug)}>
                  <Link to={to} className="hc-thumb" onClick={open} aria-label={g.title}>
                    {g.cover ? <CoverImg g={g} src={g.cover} /> : <span className="hc-cover-fallback" title={g.title} style={coverFit(g.title)}><span>{g.title}</span></span>}
                  </Link>
                  <div>
                    <Link to={to} onClick={open}><b>{g.title}</b></Link>
                    <small>{blurb(g) || `${price(g.price_cents)} · ${count(g.plays, 'play', 'plays', '次游玩')}`}</small>
                    <MatureTag g={g} />
                  </div>
                  <div className="hc-row wrap">
                    <Button size="sm" onClick={() => skip(g.slug)} aria-label={t('Skip {title}', '跳过 {title}', { title: g.title })}>{t('Skip', '跳过')}</Button>
                    <Button to={to} variant="key" size="sm" onClick={open}>{t('View', '查看')}</Button>
                  </div>
                </article>
              );
            })}
          </div>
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
  <Skeleton className="pl-loading-sections">
    <QueueHero />
    <section className="pl-sec pl-queue">
      <SectionHead title={t('Up next', '接下来')} extra={<span className="hc-badge"><SkT w={44} /></span>} />
      <div className="pl-queue-list">{[0, 1, 2].map((i) => (
        <SkGameRow key={i} i={i} wrapNote actions={<><SkBtn size="sm" w={86} /><SkBtn size="sm" w={86} /></>} />
      ))}</div>
    </section>
  </Skeleton>
);

function QueueHero() {
  return (
    <section className="pl-hero">
      <h1 className="hc-display">{t('Your discovery queue', '你的探索队列')}</h1>
      <p>{t('Find games you have not opened yet. Press → to skip the first pick or Enter to open it.', '发现还没打开过的游戏。按 → 跳过第一款，或按 Enter 打开。')}</p>
    </section>
  );
}

// HearthCade 2027 · Key Colour Player Profile (`/u/:id`)
import { useEffect, useState } from 'react';
import { api, date, Fail, getLang, Link, num, playTime, shown, t, useAct, useApp, useData, type GameCard } from '../lib';
import { Badge, Button, EmptyState, Icon, keyColorFor, keyStyle, setDocumentKeyColor } from '../ui';
import { Skeleton, Sk, SkT } from '../ui/skeleton';
import { SectionHead } from '../store';
import { creatorPath } from '../follow';
import '../follow.css';

interface ShowGame extends Pick<GameCard, 'id' | 'slug' | 'title' | 'tagline' | 'cover' | 'lang' | 'i18n' | 'age'> { minutes: number; achievements: number; last_played: number | null }
interface ProfileData {
  id: string; name: string; joined_at: number; self: boolean; private: boolean; relation: string | null;
  bio?: string | null; visibility?: string; creator?: boolean;
  stats?: { games: number; minutes: number; achievements: number; reviews: number; best_streak?: number; daily_days?: number };
  showcase?: ShowGame[];
  achievements?: { id: string; name: string; description: string; unlocked_at: number; game: { slug: string; title: string } }[];
  reviews?: { rating: number; body: string; at: number; game: { slug: string; title: string; cover: string | null } }[];
}

function FriendAction({ id, relation }: { id: string; relation: string | null }) {
  const { user } = useApp(), { busy, act } = useAct(), [rel, setRel] = useState(relation);
  if (!user || !rel || rel === 'friends' || rel === 'blocked' || rel === 'blocked_by') {
    return rel === 'friends' ? <span className="hc-badge" style={{ background: 'rgb(0 0 0 / .2)', color: 'inherit' }}>✓ {t('Friends', '好友')}</span> : null;
  }
  if (rel === 'requested') return <span className="hc-badge" style={{ background: 'rgb(0 0 0 / .2)', color: 'inherit' }}>{t('Request sent', '已发送请求')}</span>;
  const send = () => act('friend', async () => { const r = await api<{ state: string }>('/social/requests', { body: { to: id } }); setRel(r.state === 'friends' ? 'friends' : 'requested'); });
  return (
    <Button variant="onkey" onClick={() => void send()} disabled={busy === 'friend'} icon={<Icon kind="plus" />}>
      {rel === 'incoming' ? t('Accept friend request', '接受好友请求') : t('Add friend', '添加好友')}
    </Button>
  );
}

export function Profile({ id }: { id: string }) {
  const { data, error, loading, reload } = useData<ProfileData>(`/players/${encodeURIComponent(id)}?lang=${getLang()}`);
  useEffect(() => {
    if (data) {
      document.title = t('{name} · Player', '{name} · 玩家', { name: data.name });
      setDocumentKeyColor(keyColorFor(data.id || data.name));
    }
  }, [data]);

  if (error && !data) {
    return error.status === 404
      ? <EmptyState icon="user" title={t('No such player', '找不到这位玩家')} action={<Button to="/" variant="ink">{t('Back to the store', '返回商店')}</Button>}>{t('The link may be old, or the account may have closed.', '链接可能已失效，或该账户已关闭。')}</EmptyState>
      : <Fail error={error} retry={reload} />;
  }
  if (loading || !data) return <ProfileSkeleton />;
  const p = data, s = p.stats, ks = keyStyle(p.id || p.name);

  return (
    <>
      <section className="pl-prof" style={ks}>
        <span className="hc-avatar">{p.name.slice(0, 1).toUpperCase()}</span>
        <div>
          <h1 className="hc-display">{p.name}</h1>
          <p>{p.bio || t('Joined {date}', '{date} 加入', { date: date(p.joined_at) })}</p>
          {s && (
            <div className="nums">
              <div><b>{num(s.games)}</b><span>{t('Games played', '玩过的游戏')}</span></div>
              <div><b>{playTime(s.minutes * 60)}</b><span>{t('Time played', '游玩时长')}</span></div>
              <div><b>{num(s.achievements)}</b><span>{t('Achievements', '成就')}</span></div>
              <div><b>{num(s.reviews)}</b><span>{t('Reviews', '评价')}</span></div>
            </div>
          )}
        </div>
        <div className="hc-col" style={{ gap: 10 }}>
          {p.self ? (
            <Button variant="onkey" to="/account#acct-profile" icon={<Icon kind="gear" />}>{t('Edit profile', '编辑资料')}</Button>
          ) : (
            <FriendAction id={p.id} relation={p.relation} />
          )}
          {p.creator && (
            <Button variant="tint" to={creatorPath(p.id)}>{t('Creator page', '创作者主页')}</Button>
          )}
        </div>
      </section>

      {p.private ? (
        <div className="hc-surface hc-pad">
          <p className="hc-mute">{t('This profile is private. Friends may be able to see it.', '此资料未公开，好友或许可以查看。')}</p>
        </div>
      ) : (
        <>
          {!!p.showcase?.length && (
            <section className="pl-sec">
              <SectionHead title={t('Showcase', '展示柜')} />
              <div className="pl-grid sm">
                {p.showcase.map((raw) => {
                  const g = shown(raw as never) as ShowGame;
                  return (
                    <Link key={g.id} to={`/g/${g.slug}`} className="pl-card" style={keyStyle(g.slug)}>
                      <span className="hc-cover">
                        {g.cover ? <img src={g.cover} alt="" loading="lazy" /> : <span className="hc-cover-fallback">{g.title}</span>}
                        <span className="go" aria-hidden="true"><Icon kind="play" /></span>
                      </span>
                      <span className="t"><b>{g.title}</b></span>
                      <span className="m">
                        <span>{g.minutes ? playTime(g.minutes * 60) : t('Not played yet', '还没玩过')}</span>
                        {g.achievements > 0 && <span>★ {g.achievements}</span>}
                      </span>
                    </Link>
                  );
                })}
              </div>
            </section>
          )}

          {!!p.achievements?.length && (
            <section className="pl-sec">
              <SectionHead title={t('Recent achievements', '最近解锁的成就')} />
              <div className="pl-badges">
                {p.achievements.map((a) => (
                  <div key={a.game.slug + a.id} style={keyStyle(a.game.slug)}>
                    <i aria-hidden="true">★</i>
                    <span>{a.name}</span>
                    <small className="hc-mute"><Link to={`/g/${a.game.slug}`}>{a.game.title}</Link></small>
                  </div>
                ))}
              </div>
            </section>
          )}

          {!!p.reviews?.length && (
            <section className="pl-sec">
              <SectionHead title={t('Reviews', '评价')} />
              <div className="hc-col" style={{ gap: 14 }}>
                {p.reviews.map((r) => (
                  <article className="pl-review" key={r.game.slug}>
                    <header>
                      <span className="rv-who">
                        <Link to={`/g/${r.game.slug}`}><b>{r.game.title}</b></Link>
                        <small>{date(r.at)}</small>
                      </span>
                      <span className={'pl-review-badge ' + (r.rating >= 4 ? 'is-good' : r.rating <= 2 ? 'is-bad' : '')}>
                        <Icon kind={r.rating <= 2 ? 'thumbDown' : 'thumb'} />
                        <span>{r.rating}/5</span>
                      </span>
                    </header>
                    {r.body && <p>{r.body}</p>}
                  </article>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}

export const ProfileSkeleton = () => (
  <Skeleton className="pl-main">
    <Sk w="100%" h={240} style={{ borderRadius: 'var(--r-2xl)' }} />
    <div className="pl-grid sm">
      {[0, 1, 2, 3].map((i) => <Sk key={i} className="hc-cover" w="100%" h={180} />)}
    </div>
    <SkT w={180} />
  </Skeleton>
);

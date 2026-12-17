// HearthCade 2027 · Key Colour Player Profile (`/u/:id`)
import { useEffect, useId, useState } from 'react';
import { api, date, Fail, getLang, Link, num, playTime, shown, t, useAct, useApp, useData, type GameCard } from '../lib';
import { Button, coverFit, EmptyState, Icon, keyColorFor, keyStyle, wordFit, setDocumentKeyColor } from '../ui';
import { Skeleton, Sk, SkBtn, SkT } from '../ui/skeleton';
import { SkGrid } from '../skeletons';
import { creatorPath } from '../follow';
import { JamBadgesList, type JamBadge } from '../jam-badges';
import { limitText, textLength } from '../../../src/public-text.js';
import '../follow.css';

interface ShowGame extends Pick<GameCard, 'id' | 'slug' | 'title' | 'tagline' | 'cover' | 'lang' | 'i18n' | 'age'> { minutes: number; achievements: number; last_played: number | null }
interface ProfileData {
  id: string; name: string; joined_at: number; self: boolean; private: boolean; relation: string | null;
  bio?: string | null; visibility?: string; creator?: boolean;
  stats?: { games: number; minutes: number; achievements: number; reviews: number; best_streak?: number; daily_days?: number };
  showcase?: ShowGame[];
  achievements?: { id: string; name: string; description: string; unlocked_at: number; game: { slug: string; title: string } }[];
  reviews?: { rating: number; body: string; at: number; game: { slug: string; title: string; cover: string | null } }[];
  jam_badges?: JamBadge[];
}

const PANELS = ['recent', 'achievements', 'reviews'] as const;
type ProfileTab = typeof PANELS[number];

const profileTabTitle = (tab: ProfileTab) => ({
  recent: t('Recently played', '最近在玩'),
  achievements: t('Achievements', '成就'),
  reviews: t('Reviews', '评价'),
})[tab];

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
  const [tab, setTab] = useState<ProfileTab>('recent');
  const [bioExpanded, setBioExpanded] = useState(false);
  const tabsId = useId();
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
  const longBio = !!p.bio && textLength(p.bio) > 64;
  const jamBadges = p.jam_badges || [];
  const playerBadges = jamBadges.filter((b) => b.recipient_role === 'player');
  const creatorBadges = jamBadges.filter((b) => b.recipient_role !== 'player');

  return (
    <>
      <section className="pl-prof pl-player-profile" style={ks}>
        <span className="hc-avatar">{Array.from(p.name)[0]?.toUpperCase()}</span>
        <div>
          <h1 className="hc-display" title={p.name} style={wordFit(p.name)}>{p.name}</h1>
          <p>
            {p.bio ? (longBio && !bioExpanded ? limitText(p.bio, 64) + '…' : p.bio) : t('Joined {date}', '{date} 加入', { date: date(p.joined_at) })}
            {longBio && <> <button type="button" className="hc-link" style={{ color: 'inherit' }} aria-expanded={bioExpanded} onClick={() => setBioExpanded(!bioExpanded)}>
              {bioExpanded ? t('Show less', '收起') : t('Show more', '显示更多')}
            </button></>}
          </p>
          {s && (
            <div className="nums">
              <div><b>{num(s.games)}</b><span>{t('Games played', '玩过的游戏')}</span></div>
              <div><b>{playTime(s.minutes * 60)}</b><span>{t('Time played', '游玩时长')}</span></div>
              <div><b>{num(s.achievements)}</b><span>{t('Achievements', '成就')}</span></div>
              <div><b>{num(s.reviews)}</b><span>{t('Reviews', '评价')}</span></div>
            </div>
          )}
        </div>
        <div className="hc-row wrap">
          {p.self ? (
            <Button variant="onkey" size="lg" to="/account#acct-profile">{t('Edit profile', '编辑资料')}</Button>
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
          {jamBadges.length > 0 && (
            <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
              <div className="hc-row" style={{ justifyContent: 'space-between' }}>
                <h2 style={{ fontSize: 'var(--fs-xl)' }}>{t('Event badges & awards', '活动徽章与荣誉')}</h2>
                <span className="hc-small hc-mute">{num(jamBadges.length)}</span>
              </div>
              {playerBadges.length > 0 && (
                <div className="hc-col" style={{ gap: 8 }}>
                  {creatorBadges.length > 0 && <span className="hc-small hc-mute">{t('Player exploration & judging badges', '玩家探索与鉴赏徽章')}</span>}
                  <JamBadgesList badges={playerBadges} />
                </div>
              )}
              {creatorBadges.length > 0 && (
                <div className="hc-col" style={{ gap: 8 }}>
                  {playerBadges.length > 0 && <span className="hc-small hc-mute">{t('Creator event awards', '创作者活动奖项')}</span>}
                  <JamBadgesList badges={creatorBadges} />
                </div>
              )}
            </section>
          )}

          <div className="hc-tabs pl-tabs-wrap" role="tablist" aria-label={t('Profile content', '主页内容')} onKeyDown={(e) => {
            const index = PANELS.indexOf(tab);
            const next = e.key === 'ArrowRight' ? (index + 1) % PANELS.length
              : e.key === 'ArrowLeft' ? (index + PANELS.length - 1) % PANELS.length
              : e.key === 'Home' ? 0 : e.key === 'End' ? PANELS.length - 1 : -1;
            if (next < 0) return;
            e.preventDefault();
            setTab(PANELS[next]);
            e.currentTarget.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
          }}>
            {PANELS.map((key) => (
              <button key={key} id={`${tabsId}-tab-${key}`} type="button" role="tab" aria-selected={tab === key} tabIndex={tab === key ? 0 : -1} aria-controls={`${tabsId}-panel-${key}`} onClick={() => setTab(key)}>
                {profileTabTitle(key)}
              </button>
            ))}
          </div>

          <section id={`${tabsId}-panel-recent`} role="tabpanel" aria-labelledby={`${tabsId}-tab-recent`} hidden={tab !== 'recent'}>
            {p.showcase?.length ? (
              <div className="pl-grid">
                {p.showcase.map((raw) => {
                  const g = shown(raw as never) as ShowGame;
                  return (
                    <Link key={g.id} to={`/g/${g.slug}`} className="pl-card" style={keyStyle(g.slug)}>
                      <span className="hc-cover">
                        {g.cover ? <img src={g.cover} alt="" loading="lazy" /> : <span className="hc-cover-fallback" title={g.title} style={coverFit(g.title)}><span>{g.title}</span></span>}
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
            ) : <EmptyState icon="play" title={t('No public play activity yet', '还没有公开的游玩动态')} />}
          </section>

          <section id={`${tabsId}-panel-achievements`} role="tabpanel" aria-labelledby={`${tabsId}-tab-achievements`} hidden={tab !== 'achievements'}>
            {p.achievements?.length || jamBadges.length ? (
              <div className="hc-col" style={{ gap: 16 }}>
                {p.achievements?.length ? (
                  <div className="pl-badges">
                    {p.achievements.map((a) => (
                      <div key={a.game.slug + a.id} style={keyStyle(a.game.slug)}>
                        <i aria-hidden="true">★</i>
                        <span>{a.name}</span>
                        <small className="hc-mute"><Link to={`/g/${a.game.slug}`}>{a.game.title}</Link></small>
                      </div>
                    ))}
                  </div>
                ) : null}
                {jamBadges.length > 0 && (
                  <div className="hc-surface hc-pad hc-col" style={{ gap: 10 }}>
                    <h3 className="hc-h3">{t('Event badges & awards', '活动徽章与荣誉')}</h3>
                    <JamBadgesList badges={jamBadges} />
                  </div>
                )}
              </div>
            ) : <EmptyState icon="trophy" title={t('No public achievements yet', '还没有公开的成就')} />}
          </section>

          <section id={`${tabsId}-panel-reviews`} role="tabpanel" aria-labelledby={`${tabsId}-tab-reviews`} hidden={tab !== 'reviews'}>
            {p.reviews?.length ? (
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
            ) : <EmptyState icon="thumb" title={t('No public reviews yet', '还没有公开的评价')} />}
          </section>
        </>
      )}
    </>
  );
}

export const ProfileSkeleton = () => (
  <Skeleton className="pl-loading-sections">
    <section className="pl-prof pl-player-profile" style={{ background: 'var(--surface)', color: 'var(--text)' }}>
      <Sk kind="dot" className="hc-avatar" style={{ background: 'var(--fill-2)' }} />
      <div>
        <h1 className="hc-display"><SkT w="min(240px, 70%)" /></h1>
        <p><SkT w={148} /></p>
        <div className="nums">
          {[t('Games played', '玩过的游戏'), t('Time played', '游玩时长'), t('Achievements', '成就'), t('Reviews', '评价')].map((label) => <div key={label}><b><SkT w={48} /></b><span>{label}</span></div>)}
        </div>
      </div>
      <div className="hc-row wrap"><SkBtn w={126} /></div>
    </section>
    <div className="hc-tabs pl-tabs-wrap" role="tablist" aria-hidden="true">
      {PANELS.map((key, i) => <button key={key} type="button" role="tab" disabled aria-selected={i === 0}>{profileTabTitle(key)}</button>)}
    </div>
    <SkGrid n={4} />
  </Skeleton>
);

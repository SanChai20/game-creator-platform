import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { usePlayClock } from '../play-clock';
import { ago, api, blurb, needsIsolation, useIsolation, clock, count, date, dateTime, Fail, genreHue, genreName, Link, local, shown, loginUrl, markSeen, matureName, navigate, num, playTime, price, PriceTag, query, RARITY, rarity, rarityHint, rememberPlay, saleEnds, saleOn, SaleTag, Star, t, getLang, trialLabel, useAct, useApp, useData, Verdict } from '../lib';
import { Badge, Button, Card, EmptyState, KeyValue, ListPager, Notice, PlayButton, Select, Stat, StatGrid, Textarea } from '../ui';
import { SkShelf } from '../skeletons';
import { Sk, SkBtn, Skeleton, SkCrumbs, SkLines, SkT } from '../ui/skeleton';
import { MoreFrom, MoreLike, SectionHead } from '../store';
import { creatorPath, FollowButton } from '../follow';
import { CompatGate, CompatPill, CompatSection, useCompat } from '../compat-ui';
import { Stage, withPlayLang, type StageCtl } from '../player';
import { encodeJoin, onLaunch, onWatch, setActivity } from '../social';
import { useInstallHold } from '../install-tip';
import { AgeBadge, ageLabel, Glance, LangPill, LanguagesSection, playersText, type GameMeta } from '../meta-ui';
import type { Lang } from '../lib';
import { offeredListings } from '../languages';
import { legalTitle } from './Legal';
import { OPERATOR } from '../operator';
import { RefundBox, type RefundState } from '../refund-ui';
import { GiftDialog, type GameGift } from '../gift-ui';
import { DevlogSection } from '../devlog-ui';
import { ShareCard } from '../share-ui';
import { ComingSoonPanel, WishButton } from '../wishlist-ui';
import { CouponField, type Applied } from '../coupon-ui';
import { BundleLines, type BundleLine } from '../bundle-ui';
import { AddToList } from '../collection-ui';
import { CommunityBoard, ReviewReply } from '../community-ui';
import { ClipSaveDialog, ClipsSection } from '../clip-ui';
import { LevelsSection } from '../level-ui';
import type { ClipTake } from '../player';


export { Stage } from '../player';

/** The signed-in player's own progress in this game: what the platform recorded and what the game saved. Never anyone else's. */
function MyProgress({ slug, playing }: { slug: string; playing: boolean }) {
  const { act, busy } = useAct();
  const { data, loading, reload } = useData<any>(`/games/${encodeURIComponent(slug)}/progress`);
  const [sure, setSure] = useState(false);
  useEffect(() => { if (!playing) void reload(); }, [playing]); // eslint-disable-line react-hooks/exhaustive-deps
  // usually there is nothing to show, so nothing is held open for it while it loads
  if (!data || (!data.sessions && !data.saves.keys && !Object.keys(data.stats).length)) return null;
  const stats = Object.entries(data.stats as Record<string, number>).slice(0, 8), best = Object.entries(data.best as Record<string, number>).slice(0, 4);
  const reset = () => act('reset', async () => { await api(`/games/${encodeURIComponent(slug)}/progress`, { method: 'DELETE' }); setSure(false); await reload(); }, t('Your progress in this game was reset.', '你在这款游戏中的进度已重置。'));
  return (
    <Card title={t('Your progress', '你的进度')} aside={<span className="dim fs-sm">{t('Only you see this', '仅你可见')}</span>} pad>
      <KeyValue items={[
        [t('Sessions', '游玩次数'), num(data.sessions)],
        [t('Time played', '游玩时长'), playTime(data.seconds)],
        [t('Last played', '上次游玩'), ago(data.last_played)],
        [t('Saved game', '存档'), data.saves.keys ? `${t('Saved', '已保存')} · ${ago(data.saves.last_saved)}` : '—'],
        ...best.map(([k, v]) => [`${t('Best', '最佳')} · ${k}`, <span className="mono">{num(v)}</span>] as [string, ReactNode]),
        ...stats.map(([k, v]) => [k.replace(/[_-]+/g, ' '), <span className="mono">{num(v)}</span>] as [string, ReactNode]),
      ]} />
      {(data.saves.keys > 0 || stats.length > 0 || best.length > 0) && (sure
        ? <div className="row"><span className="mute fs-sm grow">{t('Delete your saves, stats and scores in this game?', '删除你在这款游戏中的存档、统计和分数？')}</span><Button size="sm" variant="ghost" onClick={() => setSure(false)}>{t('Cancel', '取消')}</Button><Button size="sm" onClick={reset} disabled={busy === 'reset'}>{t('Reset', '重置')}</Button></div>
        : <div><Button size="sm" variant="ghost" onClick={() => setSure(true)}>{t('Reset my progress', '重置我的进度')}</Button></div>)}
    </Card>
  );
}

interface Ach { id: string; name: string; description: string; hidden: boolean; unlocked_at: number | null; percent: number; stat?: string; goal?: number }
/** The game's achievements: everyone sees the list and how rare each one is; a signed-in player also sees which they unlocked. */
function Achievements({ slug, playing }: { slug: string; playing: boolean }) {
  const { data, reload } = useData<{ achievements: Ach[]; total: number; unlocked: number; players: number }>(`/games/${encodeURIComponent(slug)}/achievements?lang=${getLang()}`);
  const [all, setAll] = useState(false);
  useEffect(() => { if (!playing) void reload(); }, [playing]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data || !data.total) return null;
  // unlocked first (newest first), then the rest from the most common to the rarest
  const list = [...data.achievements].sort((a, b) => (b.unlocked_at || 0) - (a.unlocked_at || 0) || b.percent - a.percent);
  const shownList = all ? list : list.slice(0, 6);
  return (
    <Card title={t('Achievements', '成就')} aside={<span className="dim fs-sm">{data.unlocked ? t('{n} of {total} unlocked', '已解锁 {n}/{total}', { n: data.unlocked, total: data.total }) : count(data.total, 'achievement', 'achievements', '个成就')}</span>} pad>
      {data.unlocked > 0 && <span className="cont-bar" aria-hidden="true"><b style={{ width: `${Math.round((data.unlocked / data.total) * 100)}%` }} /></span>}
      <ul className="ach-list">
        {shownList.map((a) => (
          <li key={a.id} className={a.unlocked_at ? 'on' : ''}>
            <span className="ach-ico" aria-hidden="true">{a.unlocked_at ? '★' : a.hidden ? '?' : '☆'}</span>
            <span className="grow">
              <b>{a.name || t('Hidden achievement', '隐藏成就')}</b>
              <span className="mute fs-sm">{a.description || (a.hidden && !a.unlocked_at ? t('Keep playing to find it.', '继续游玩来发现它。') : '')}</span>
            </span>
            <span className="dim fs-sm num" title={t('Share of players who unlocked it', '解锁该成就的玩家比例')}>{data.players ? `${a.percent}%` : ''}</span>
          </li>
        ))}
      </ul>
      {list.length > 6 && <div><Button size="sm" variant="ghost" onClick={() => setAll(!all)}>{all ? t('Show fewer', '收起') : t('Show all {n}', '显示全部 {n} 个', { n: list.length })}</Button></div>}
    </Card>
  );
}

/**
 * The warning an adults-only game shows before it starts. The player must confirm; the server refuses to start the game
 * without that confirmation (POST /games/:slug/play with confirm_mature).
 */
function MatureGate({ cats, onConfirm, onCancel }: { cats: string[]; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className="mgate" role="alertdialog" aria-modal="true" aria-labelledby="mgate-h" aria-describedby="mgate-d">
      <AgeBadge age={18} />
      <h3 id="mgate-h">{t('Adults only', '仅限成人')}</h3>
      <ul>{cats.map((c) => <li key={c}>{matureName(c)}</li>)}</ul>
      <p id="mgate-d">{t('Its creator declared that this game contains content for adults only. Continue only if you are 18 or older and want to see it.', '作者声明这款游戏包含仅限成人的内容。仅当你已年满 18 岁并希望观看这些内容时才继续。')}</p>
      <div className="row"><Button size="sm" variant="ghost" onClick={onCancel}>{t('Go back', '返回')}</Button><Button size="sm" variant="primary" onClick={onConfirm}>{t('I am 18 or older, continue', '我已年满 18 岁，继续')}</Button></div>
    </div>
  );
}

/** The play URL with the viewer's platform language, read by the SDK as GCP.lang. */
const withJoin = (u: string, j: string | null) => { if (!j) return u; try { const x = new URL(u, location.href); x.searchParams.set('gcp_join', j); return x.toString(); } catch { return u; } };
const withLevel = (u: string, l: string | null) => { if (!l) return u; try { const x = new URL(u, location.href); x.searchParams.set('gcp_level', l); return x.toString(); } catch { return u; } };
const withWatch = (u: string, w: string | null) => { if (!w) return u; try { const x = new URL(u, location.href); x.searchParams.set('gcp_watch', w); return x.toString(); } catch { return u; } };
const withLang = (u: string, cont = false) => { const l = withPlayLang(u); if (!cont) return l; try { const x = new URL(l, location.href); x.searchParams.set('gcp_continue', '1'); return x.toString(); } catch { return l; } };

/** Where the player left off, from the game's GCP.resume or else from the platform's own record: one line under Continue. */
export function resumeLine(c: { last_played: number; saved_at: number | null; resume: { label: string; detail?: string } | null }) {
  return c.resume ? [c.resume.label, c.resume.detail].filter(Boolean).join(' · ') : t('Saved {time}', '{time}存档', { time: ago(c.saved_at || c.last_played) });
}

export function Game({ slug }: { slug: string }) {
  const { user, toast, config, refresh } = useApp(), { busy, act } = useAct();
  // arrived from a shared link or an embed card (?ref=share, ?ref=embed): the creator's analytics count it apart
  const ref = useRef(['share', 'embed'].includes(query().get('ref') || '') ? query().get('ref') : null).current;
  const { data, error, loading, reload } = useData<any>(`/games/${encodeURIComponent(slug)}${ref ? `?ref=${ref}` : ''}`);
  useIsolation(data?.isolated);
  // on the player's wishlist (src/wishlist.js): coming soon games, and paid games not bought yet
  const [wished, setWished] = useState(false);
  useEffect(() => { setWished(!!data?.wished); }, [data?.wished]);
  // the tab names the game after an in-app move too, as the server names it on a first load (audit M9)
  useEffect(() => { if (data?.game?.title) document.title = `${data.game.title} · ${config.settings.brand_name}`; }, [data?.game?.title, config.settings.brand_name]);
  const [url, setUrl] = useState<string | null>(null), stage = useRef<StageCtl>(null), session = useRef<string | null>(null), ticket = useRef<string | null>(null);
  const [giftMode, setGiftMode] = useState<{ mode: 'give' | 'ask'; to?: string } | null>(null);
  const [coupon, setCoupon] = useState<Applied | null>(null);
  const [take, setTake] = useState<ClipTake | null>(null);
  useInstallHold(!!url || busy === 'play');   // the install popup never opens over a game that is starting or running
  // While the game is open, this page checks in with the platform every 30 seconds: the platform's own play clock, which
  // every play number comes from (plays, play time, players online, trial and refund time), not the game's heartbeats.
  usePlayClock(url ? session.current : null, url ? ticket.current : null);
  const [rating, setRating] = useState(0), [body, setBody] = useState('');
  // Compatibility: this browser checked against the live version's requirements; a failing device is asked before launch.
  const cv = useCompat(data?.compat), [gate, setGate] = useState(false);
  // An adults-only game: its picture stays blurred and it starts only after the player confirms the warning (asked on every visit).
  const [adultOk, setAdultOk] = useState(false), [adultGate, setAdultGate] = useState(false);
  // A free-trial session: when it ends (by the clock here or by the game's word from the server), the game is closed.
  const [trialEnd, setTrialEnd] = useState<number | null>(null), [tick, setTick] = useState(0), [trialDone, setTrialDone] = useState(false);
  // Opened from big-screen mode (?tv=1, web/src/bigscreen.tsx): the game fills the screen, and Quit goes back there.
  const tv = useRef(query().get('tv') === '1').current;
  const quitGame = useCallback(() => { setUrl(null); setTrialEnd(null); if (tv) { navigate('/tv'); return; } void reload(); }, [reload, tv]);
  // Who the running session plays as. It is bound to that identity: when the browser's account changes (here, in another
  // tab, or the server says the session ended), the game is closed so it never plays on as the wrong player.
  const [playingAs, setPlayingAs] = useState<{ id: string; name: string; guest: boolean } | null>(null);
  const [ended, setEnded] = useState<string | null>(null), restarted = useRef(0), startRef = useRef<() => void>(() => {});
  const closeFor = useCallback((reason: string) => {
    if (document.fullscreenElement) void document.exitFullscreen();
    setUrl(null); setTrialEnd(null); setPlayingAs(null); setEnded(reason); void reload();
  }, [reload]);
  const onSessionEnded = useCallback((reason: string) => {
    // The token simply ran out (a reload late in a session): start a fresh one for the same player, once a minute at most.
    if (reason === 'expired' && Date.now() - restarted.current > 60000) { restarted.current = Date.now(); setUrl(null); setTimeout(() => startRef.current(), 50); return; }
    void refresh().catch(() => {}); closeFor(reason);
  }, [closeFor, refresh]);
  useEffect(() => {
    if (url && playingAs && (playingAs.guest ? !!user : user?.id !== playingAs.id)) closeFor(playingAs.guest ? 'signed_in' : 'signed_out');
  }, [user?.id, url, playingAs, closeFor]); // eslint-disable-line react-hooks/exhaustive-deps
  const endTrial = useCallback(() => { if (document.fullscreenElement) void document.exitFullscreen(); setUrl(null); setTrialEnd(null); setTrialDone(true); void reload(); }, [reload]);
  useEffect(() => {
    if (trialEnd === null) return;
    const i = setInterval(() => { setTick((n) => n + 1); if (Date.now() >= trialEnd + 4000) endTrial(); }, 1000);
    return () => clearInterval(i);
  }, [trialEnd, endTrial]);

  // Back from checkout: confirm the session so access does not wait for the webhook.
  useEffect(() => {
    const paid = query().get('paid'); if (!paid) return;
    navigate(`/g/${slug}`, true);
    if (!user) return;
    api<{ result: string }>('/billing/confirm', { body: { session_id: paid } }).then((r) => {
      // a gift: the game went to the friend (duplicate_refunded: they had it already, so the payment was given back)
      toast(r.result === 'gift' ? t('Gift sent. Your friend can play it now, and you both got a notification.', '礼物已送出。好友现在就能游玩，你们双方都收到了通知。')
        : r.result === 'duplicate_refunded' ? t('Your friend already had this game, so your payment was refunded in full.', '好友已拥有这款游戏，你的付款已全额退回。')
        : t('Purchase complete. Enjoy the game.', '购买成功，祝你玩得开心。'));
      void reload();
    }, (e) => toast((e as Error).message, true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { markSeen(slug); }, [slug]);
  // Opened from a game's own address (?play=1): start at once for whoever is signed in here (a visitor signs in first, unless guests may play). Only where
  // nothing has to be asked first (an adults-only warning, buying); otherwise the page shows what is needed.
  const auto = useRef(query().get('play') === '1');
  // A friend's invite or a join from the friends panel (?join=…, or handed over while this page is open): the game is
  // started with it in gcp_join, where the SDK reads it (GCP.launch.join) to seat the player in the friend's match.
  const joinRef = useRef<string | null>(query().get('join'));
  // "Watch" on a friend (?watch=<room>): the game opens with GCP.launch.watch and joins that room as a spectator.
  const watchRef = useRef<string | null>(query().get('watch'));
  // "Play" on a player-made level (?level=<id>, or the level shelf below): the game opens with GCP.launch.level.
  const levelRef = useRef<string | null>(/^lvl_[a-z0-9]{6,24}$/.test(query().get('level') || '') ? query().get('level') : null);
  useEffect(() => onWatch((s, w) => {
    if (s !== slug || !data) return false;
    watchRef.current = w; joinRef.current = null;
    if (url) { setUrl(null); setTimeout(() => startRef.current(), 50); } else startRef.current();
    return true;
  }), [slug, data, url]);
  useEffect(() => onLaunch((s, j) => {
    if (s !== slug || !data) return false;
    joinRef.current = encodeJoin(j);
    if (url) { setUrl(null); setTimeout(() => startRef.current(), 50); } else startRef.current();
    return true;
  }), [slug, data, url]);
  useEffect(() => { if (tv && url) { const id = setTimeout(() => stage.current?.enter(), 60); return () => clearTimeout(id); } }, [tv, url]);
  // B on a controller, with no game running: back to big-screen mode
  useEffect(() => {
    if (!tv) return;
    const back = (e: Event) => { if ((e as CustomEvent).detail?.button === 'back' && !url && !document.querySelector('[role=dialog]')) { e.preventDefault(); navigate('/tv'); } };
    window.addEventListener('gcp-pad', back); return () => window.removeEventListener('gcp-pad', back);
  }, [tv, url]);
  // Friends see this game, and for how long, while it runs for a signed-in player.
  const playTitle = data?.game ? local(data.game, 'title') : undefined;
  useEffect(() => { setActivity(url && user && playingAs && !playingAs.guest && playTitle ? { slug, title: playTitle } : null); }, [url, user?.id, playingAs, slug, playTitle]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => setActivity(null), []);
  // Continue (the default once the player has progress here) opens the game with GCP.launch.continue, so it can load the
  // saved run; "Start from the title screen" opens it without. Kept in a ref so the adult and compatibility gates keep it.
  const wantCont = useRef(query().get('continue') !== '0');
  useEffect(() => {
    if (!auto.current || !data) return; auto.current = false;
    navigate(`/g/${slug}`, true);
    const g = data.game, free = g.price_cents === 0 || data.owned, guest = !user && config.settings.require_login_to_play === false && g.price_cents === 0;
    if (g.status !== 'live' || !free) return;
    // Signed out where sign-in is required: straight to sign-in, which brings the player back here to start the game.
    if (!user && !guest) { navigate(loginUrl(`/g/${slug}?play=1`), true); return; }
    if (!(data.mature?.length || g.mature?.length)) startRef.current();
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (data?.my_review) { setRating(data.my_review.rating); setBody(data.my_review.body || ''); } }, [data?.my_review]);

  if (error && !data) return <div className="wrap page">{error.status === 404 ? <EmptyState title={t('This game is not available', '该游戏暂不可用')} action={<Button to="/">{t('Browse games', '浏览游戏')}</Button>}>{t('It may have been taken offline by its creator.', '它可能已被创作者下线。')}</EmptyState> : <Fail error={error} retry={reload} />}</div>;
  if (loading && !data) return <GameSkeleton />;
  const g = data.game, live = g.status === 'live', paid = g.price_cents > 0, locked = paid && !data.owned;
  // the creator switches the board, clips and level sharing on and off in the console
  const settingsTo = data.is_owner ? `/console/p/${g.id}/community` : undefined;
  const soon = (live ? null : data.coming_soon) as { release_note: string | null } | null;
  const trial = locked ? data.trial as { minutes: number; used_seconds: number; remaining_seconds: number; over: boolean } | null : null;
  const canTry = !!trial && !trial.over, leftMin = trial ? Math.max(1, Math.ceil(trial.remaining_seconds / 60)) : 0, fresh = !!trial && trial.used_seconds === 0;
  const left = trialEnd !== null ? Math.max(0, (trialEnd - Date.now()) / 1000) : 0; void tick;

  // Every game needs an account unless the admin switches "Require login to play" off, which opens free games to guests (the server enforces it).
  const guestOk = !user && config.settings.require_login_to_play === false && g.price_cents === 0;
  const mature: string[] = data.mature?.length ? data.mature : g.mature || [], adult = mature.length > 0;
  const play = (confirmed = adultOk) => {
    if (!user && !guestOk) return navigate(loginUrl(`/g/${slug}?play=1`));
    if (adult && !confirmed) { setAdultGate(true); return; }
    if (user && cv?.verdict === 'no') { setGate(true); return; }
    start(confirmed);
  };
  startRef.current = () => play();
  const confirmAdult = () => { setAdultOk(true); setAdultGate(false); play(true); };
  const start = (confirmed = adultOk) => {
    setGate(false);
    if (!user && !guestOk) return navigate(loginUrl(`/g/${slug}?play=1`));
    stage.current?.enterOnPhone();   // phones and tablets start in fullscreen; in the click itself, or the browser refuses
    void act('play', async () => { const r = await api<{ url: string; isolated?: boolean; session: string; clock?: string; trial?: { remaining_seconds: number }; player?: { id: string; name: string; guest: boolean } }>(`/games/${slug}/play`, { method: 'POST', ...(adult ? { body: { confirm_mature: confirmed } } : {}) }); if (needsIsolation(r.isolated)) return; session.current = r.session; ticket.current = r.clock || null; setTrialDone(false); setEnded(null); setPlayingAs(r.player || null); setTrialEnd(r.trial ? Date.now() + r.trial.remaining_seconds * 1000 : null); const j = joinRef.current, w = j ? null : watchRef.current, lv = j || w ? null : levelRef.current; joinRef.current = null; watchRef.current = null; levelRef.current = null; setUrl(withLevel(withWatch(withJoin(withLang(r.url, wantCont.current && !!data.continue && !j && !w && !lv), j), w), lv)); rememberPlay({ slug: g.slug, title: g.title, cover: adult ? null : g.cover || g.screenshot || null, lang: g.lang, i18n: adult ? undefined : g.i18n }); }).then((ok) => { if (!ok) stage.current?.exit(); });
  };
  const buy = () => {
    if (!user) return navigate(loginUrl());
    void act('buy', async () => { const r = await api<{ url: string }>(`/games/${slug}/buy`, coupon ? { body: { coupon: coupon.code } } : { method: 'POST' }); location.href = r.url; });
  };
  // The library: a free game is added (or removed) here; a paid one is in it from the moment it is bought.
  const inLibrary = data.library as 'bought' | 'added' | null;
  const toggleLibrary = () => act('lib', async () => { await api(`/me/library/${slug}`, { method: inLibrary ? 'DELETE' : 'POST' }); await reload(); },
    inLibrary ? t('Removed from your library. Your progress is kept.', '已从游戏库移除，进度会保留。') : t('Added to your library.', '已加入游戏库。'));
  const review = () => act('review', async () => { await api(`/games/${slug}/reviews`, { body: { rating, body } }); await reload(); }, t('Thanks. Your review is saved.', '感谢，评价已保存。'));
  const total = data.rating_dist.reduce((a: number, b: number) => a + b, 0);
  const canReview = !!user && !data.is_owner && (data.played || !config.settings.review_requires_play);

  const meta = data.meta as GameMeta | null | undefined, listings = offeredListings(g.lang || 'en', Object.keys(g.listing_i18n || {}), null) as Lang[];
  const title = local(g, 'title'), tagline = blurb({ title, tagline: local(g, 'tagline') }), description = local(g, 'description'), controls = local(g, 'controls');
  const genre = g.tags?.[0] as string | undefined, R = RARITY[rarity(g)], h = genre ? genreHue(genre) : 350;
  const tryLabel = fresh || !user ? t('Try free · {minutes} min', '免费试玩 · {minutes} 分钟', { minutes: trial?.minutes ?? 0 }) : t('Continue trial · {left} min left', '继续试玩 · 剩 {left} 分钟', { left: leftMin });
  const cont = !locked && live && user ? data.continue as { last_played: number; saved_at: number | null; resume: { label: string; detail?: string; progress?: number } | null } | null : null;
  const toStage = (c = true) => { wantCont.current = c; play(); document.querySelector('.stage')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); };
  // The panel beside the stage (see the aside below): one primary action, the secondary ones under it, small print last.
  const canGift = !!user && !!data.gift && !data.is_owner && !!config.payments;
  // what this buyer pays: the lowest of the price now, a discount code and a bundle price (the server charges the same)
  const offer = data.bundle_offer as { title: string; slug: string; percent_off: number; price_cents: number } | null;
  const payCents = Math.min(g.price_cents, coupon ? coupon.price_cents : Infinity, offer ? offer.price_cents : Infinity);
  const cta = !live ? null : locked
    ? (canGift ? <BuyMenu label={<>{t('Buy game', '购买游戏')} · {price(payCents)}</>} price={price(payCents)} disabled={busy === 'buy' || !config.payments} onBuy={buy} onAsk={() => setGiftMode({ mode: 'ask' })} />
      : <Button variant="primary" size="lg" onClick={buy} disabled={busy === 'buy' || !config.payments}>{t('Buy game', '购买游戏')} · {price(payCents)}</Button>)
    : <Button variant="primary" size="lg" onClick={() => toStage()} disabled={busy === 'play' || !!url}>{url ? t('Playing', '游玩中') : <><i className="play-tri" aria-hidden="true" />{cont ? t('Continue', '继续游戏') : t('Play now', '立即游玩')}</>}</Button>;
  const resumeNote = !locked && live && cont && !url
    ? <p className="gp-resume"><span className="clip">{resumeLine(cont)}</span>{cont.resume?.progress != null && <span className="cont-bar" aria-hidden="true"><b style={{ width: `${Math.round(cont.resume.progress * 100)}%` }} /></span>}<button type="button" className="linkish" onClick={() => toStage(false)}>{t('Start from the title screen', '从标题画面开始')}</button></p>
    : null;
  const tryBtn = live && locked && canTry && !url ? <Button onClick={() => toStage()} disabled={busy === 'play'}>{tryLabel}</Button> : null;
  const giftBtn = live && canGift ? <Button onClick={() => setGiftMode({ mode: 'give' })}><GiftIcon />{t('Gift to a friend', '赠送给好友')}</Button> : null;

  return (
    <div className="gpage" style={{ '--h': h, '--rc': R.color } as CSSProperties}>
      <div className="wrap page">
        {tv && <div className="row"><Button size="sm" variant="ghost" onClick={() => navigate('/tv')} data-pad-start>{t('Back to big screen', '返回大屏模式')}</Button></div>}
        <nav className="crumbs" aria-label={t('Breadcrumb', '导航路径')}>
          <Link to="/">{t('Store', '商店')}</Link><i>/</i>
          {genre && <><Link to={`/c/${encodeURIComponent(genre)}`}>{genreName(genre)}</Link><i>/</i></>}
          <span className="clip">{title}</span>
        </nav>

        {adult && (
          <div className="mature-note" role="note">
            <AgeBadge age={18} />
            <div className="stack s"><b>{t('Adults only', '仅限成人')} · {mature.map(matureName).join(' · ')}</b><span className="mute fs-sm">{t('Its creator declared this content, and the platform checked it when the game was reviewed. You will be asked to confirm that you are 18 or older before it starts.', '作者已声明这些内容，平台在审核时也做了检查。开始游戏前，你需要确认自己已年满 18 岁。')}</span></div>
          </div>
        )}
        {ended && !url && (
          <div className="gp-ended"><Notice tone="info" title={t('The game was closed', '游戏已关闭')} actions={<Button size="sm" variant="primary" onClick={() => { setEnded(null); play(); }}>{t('Play again', '重新开始')}</Button>}>
            {ended === 'signed_in' ? t('You signed in, so the guest session ended. Play again to continue on your account.', '你已登录，访客会话已结束。重新开始即可在你的账号上继续。')
              : ended === 'signed_out' ? t('This browser signed out or switched accounts, so the game was closed. Its progress stays with the account it was played on.', '此浏览器已退出登录或切换了账号，游戏已关闭。进度保留在游玩时使用的账号中。')
              : t('The play session ended. Play again to start a new one.', '游玩会话已结束。重新开始即可开启新会话。')}
          </Notice></div>
        )}
        {url && trialEnd !== null && trial && (
          <div className="trial-bar ink" role="status">
            <span>{t('Free trial', '免费试玩')}</span>
            <b className={'tb-left' + (left < 60 ? ' low' : '')}>{clock(left)}</b>
            <span className="trial-meter" aria-hidden="true"><b style={{ width: `${Math.min(100, (left / (trial.minutes * 60)) * 100)}%` }} /></span>
            <span className="mute">{t('left', '剩余')}</span>
            <Button size="sm" variant="primary" onClick={buy} disabled={busy === 'buy' || !config.payments}>{t('Buy', '购买')} · {price(payCents)}</Button>
          </div>
        )}
        <div className="gp-top">
          <Stage social={!!user} ctl={stage} poster={shown(g).cover || g.screenshot} blur={adult && !adultOk} seed={g.slug} url={url} starting={busy === 'play'} onTrialOver={endTrial} onSessionEnded={onSessionEnded} onQuit={quitGame} orientation={data.compat?.requirements?.orientation} controls={data.controls} badge={url && trialEnd !== null ? clock(left) : undefined} onClip={data.clips_open && user && !playingAs?.guest ? (c) => { stage.current?.exit(); setTake(c); } : undefined}>
            <div className="stack l" style={{ justifyItems: 'center' }}>
              {adultGate ? <MatureGate cats={mature} onConfirm={confirmAdult} onCancel={() => setAdultGate(false)} /> : gate && cv ? <CompatGate v={cv} onPlay={() => start()} onCancel={() => setGate(false)} /> : !live ? (soon ? <ComingSoonPanel slug={slug} note={soon.release_note} wished={wished} onChange={setWished} owner={!!data.is_owner} /> : <><Badge tone="accent">{t('Offline', '已下线')}</Badge><p className="mute">{t('This game is not live right now.', '该游戏目前未上线。')}</p></>)
                : locked && canTry ? <>
                  <PlayButton onClick={() => play()} disabled={busy === 'play'}>{busy === 'play' ? t('Starting…', '启动中…') : fresh || !user ? t('Try it free', '免费试玩') : t('Continue trial', '继续试玩')}</PlayButton>
                  <span className="mute fs-sm">{!user ? t('Sign in to start a {minutes}-minute free trial.', '登录即可开始 {minutes} 分钟免费试玩。', { minutes: trial!.minutes }) : fresh ? (trial!.minutes === 1 ? t('1 minute free, then {price} to keep playing.', '免费 1 分钟，之后 {price} 即可继续游玩。', { price: price(payCents) }) : t('{minutes} minutes free, then {price} to keep playing.', '免费 {minutes} 分钟，之后 {price} 即可继续游玩。', { minutes: trial!.minutes, price: price(payCents) })) : trial!.minutes === 1 ? t('Under a minute of your free minute left.', '1 分钟免费试玩即将用完。') : t('{left} of {minutes} free minutes left.', '免费 {minutes} 分钟还剩 {left} 分钟。', { left: leftMin, minutes: trial!.minutes })}</span>
                  <Button size="sm" variant="ghost" onClick={buy} disabled={busy === 'buy' || !config.payments}>{t('Or buy now', '或直接购买')} · {price(payCents)}</Button>
                </>
                : locked ? <>{trial?.over && <b>{trialDone ? t('Your free trial has ended', '免费试玩已结束') : t('You have used your {minutes}-minute free trial', '你已用完 {minutes} 分钟免费试玩', { minutes: trial.minutes })}</b>}<PlayButton buy onClick={buy} disabled={busy === 'buy' || !config.payments}>{t('Buy', '购买')} · {price(g.price_cents)}</PlayButton><span className="mute fs-sm">{config.payments ? trial?.over ? t('Buy it to keep playing. Your saves are kept.', '购买后即可继续游玩，存档会保留。') : t('One payment. Play as much as you like.', '一次购买，畅玩无限。') : t('Purchases are not open yet on this platform.', '平台暂未开放购买。')}</span></>
                : <><PlayButton onClick={() => { wantCont.current = true; play(); }} disabled={busy === 'play'}>{busy === 'play' ? t('Starting…', '启动中…') : cont ? t('Continue', '继续游戏') : t('Play', '开始游戏')}</PlayButton>{cont && <span className="mute fs-sm stage-resume">{resumeLine(cont)}</span>}{!user && <span className="mute fs-sm">{guestOk ? t('Playing as a guest. Sign in to keep your progress on every device.', '正在以访客身份游玩。登录后进度可在所有设备上保留。') : t('Sign in to play. It takes a few seconds.', '登录后即可游玩，只需几秒。')}</span>}</>}
            </div>
          </Stage>
          <aside className="gp-cap">
            <header className="gp-head">
              {g.tags.length > 0 && <div className="gp-tags">{g.tags.slice(0, 4).map((x: string) => <Link key={x} to={`/c/${encodeURIComponent(x)}`} className="gtag" style={{ '--h': genreHue(x) } as CSSProperties}>{genreName(x)}</Link>)}</div>}
              <h1>{title}</h1>
              <div className="by-creator dim fs-sm"><Link to={creatorPath(g.owner_id)} className="sig">{g.author}</Link>{!data.is_owner && <FollowButton id={g.owner_id} name={g.author} size="sm" quiet />}</div>
              {tagline && <p className="lede">{tagline}</p>}
              {(meta?.rating || rarity(g) !== 'common' || !!g.playing) && (
                <div className="gp-head-r">{meta?.rating && <a href="#at-a-glance" className="age-link"><AgeBadge age={meta.rating.age} /></a>}{rarity(g) !== 'common' && <span className="rar-pill" title={rarityHint()}>{R.name()}</span>}{!!g.playing && <span className="live-pill big"><i className="live-dot" aria-hidden="true" />{num(g.playing)} {t('playing now', '人正在玩')}</span>}</div>
              )}
            </header>
            {live ? (
              <div className="gp-buy surface">
                <div className="gp-buy-top">
                  <div className="gp-price-row"><PriceTag g={g} className="gp-price" /><SaleTag g={g} />{trial && locked && <span className="trial-tag">{trial.over ? t('Free trial used', '已用完免费试玩') : trialLabel(trial.minutes)}</span>}{paid && data.owned && !data.is_owner && <Badge tone="good">{t('Owned', '已拥有')}</Badge>}</div>
                  <div className="gp-buy-act">{cta}</div>
                </div>
                {resumeNote}
                {locked && saleOn(g) && <p className="gp-sale-ends">{saleEnds(saleOn(g)!.ends_at)} · {t('then {price}', '之后恢复 {price}', { price: price(saleOn(g)!.regular_cents) })}</p>}
                {locked && offer && <p className="fs-sm gp-coupon"><Badge tone="good">{t('Bundle price', '合集价')}</Badge> {t('You own another game of {title}: {pct}% off.', '你已拥有「{title}」中的其他游戏：{pct}% 折扣。', { title: offer.title, pct: offer.percent_off })}</p>}
                {locked && !data.is_owner && config.payments && <CouponField slug={slug} applied={coupon} onApply={setCoupon} />}
                {locked && <BundleLines lines={(data.bundles || []) as BundleLine[]} />}
                {canGift && <GiftRequests gift={data.gift as GameGift} locked={locked} onGive={(to) => setGiftMode({ mode: 'give', to })} />}
                {data.refund && !data.is_owner && <RefundBox st={data.refund as RefundState} title={title} onDone={reload} compact />}
                {(data.compat || meta) && <div className="gp-pills">{data.compat && <a href="#compatibility" className="cpill-link"><CompatPill v={cv} /></a>}{meta && <a href="#languages" className="cpill-link"><LangPill l={meta.languages} /></a>}</div>}
                <p className="gp-fine">
                  <span>{url && playingAs ? (playingAs.guest ? t('Playing as a guest on this browser.', '正在以访客身份在此浏览器游玩。') : t('Playing as {name}. Progress saves to this account.', '正在以 {name} 的身份游玩，进度保存到该账号。', { name: playingAs.name })) : t('Runs in your browser. Nothing to install.', '在浏览器中运行，无需安装。')}</span>
                  {user && inLibrary && <Link to="/library">{t('In your library', '已在你的游戏库中')} →</Link>}
                  {locked && config.payments && <span>{t('Sold by {op}. Payments by Stripe.', '由 {op} 销售，付款由 Stripe 处理。', { op: OPERATOR.name })} <Link to="/legal/terms">{legalTitle('terms')}</Link> · <Link to="/legal/refunds">{legalTitle('refunds')}</Link></span>}
                </p>
              </div>
            ) : soon ? <div className="gp-buy surface"><Badge tone="accent">{t('Coming soon', '即将推出')}</Badge>{soon.release_note && <p className="gp-buy-note"><b>{soon.release_note}</b></p>}{!data.is_owner && <div className="gp-buy-act"><WishButton slug={slug} wished={wished} onChange={setWished} block size="lg" /></div>}<p className="gp-buy-note">{t('Not out yet. Players who wishlist it are told when it is released.', '尚未推出。加入愿望单的玩家会在发布时收到通知。')}</p></div> : <div className="gp-buy surface"><Badge tone="accent">{t('Offline', '已下线')}</Badge><p className="gp-buy-note">{t('This game is not live right now.', '该游戏目前未上线。')}</p></div>}
            {live && (tryBtn || giftBtn || (user && paid && locked && !data.is_owner && (data.can_wish || wished)) || (user && !paid)) && (
              <div className="gp-sec-acts">
                {user && paid && locked && !data.is_owner && (data.can_wish || wished) && <WishButton slug={slug} wished={wished} onChange={setWished} />}
                {user && !paid && <Button variant="secondary" onClick={toggleLibrary} disabled={busy === 'lib'} aria-pressed={!!inLibrary}>{inLibrary ? <>✓ {t('In your library', '已在游戏库中')}</> : <>+ {t('Add to library', '加入游戏库')}</>}</Button>}
                {tryBtn}
                {giftBtn}
              </div>
            )}
            {live && <AddToList slug={g.slug} />}
            <dl className="gp-facts">
              <div><dt>{t('Players say', '玩家评价')}</dt><dd><Verdict g={g} full /></dd></div>
              {meta?.rating && <div><dt>{t('Age rating', '年龄分级')}</dt><dd>{ageLabel(meta.rating.age)}</dd></div>}
              {meta?.players && <div><dt>{t('Players', '玩家')}</dt><dd>{playersText(meta.players)}</dd></div>}
              {!soon && <div><dt>{t('Released', '发布')}</dt><dd>{date(g.published_at)}</dd></div>}
            </dl>
            {g.tags.length > 4 && <div className="gp-tags">{g.tags.map((x: string) => <Link key={x} to={`/c/${encodeURIComponent(x)}`} className="gtag" style={{ '--h': genreHue(x) } as CSSProperties}>{genreName(x)}</Link>)}</div>}
            {!soon && <div className="seal"><i aria-hidden="true"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.3 5 8.6l4.5-5" /></svg></i><b>{t('Verified playable', '已验证可玩')}</b><span>{t('Every game here was run in a real browser and checked for playability before it went live.', '这里的每款游戏在上线前都在真实浏览器中运行并通过了可玩性验证。')}</span></div>}
          </aside>
        </div>

        {data.is_owner && <div className="gp-own"><Notice actions={<Button size="sm" to={`/console/p/${g.id}`}>{t('Open in console', '在控制台打开')}</Button>}>{t('This is your game. Players see this page.', '这是你的游戏，玩家看到的就是这个页面。')}</Notice></div>}

        <div className="gp">
          <div className="stack xl">
            {(description || controls) && (
              <section className="stack l">
                <SectionHead title={t('About this game', '关于这款游戏')} />
                {description && <div className="prose">{description}</div>}
                {controls && <div className="gp-controls"><span className="eyebrow">{t('Controls', '操作方式')}</span><div className="prose">{controls}</div></div>}
              </section>
            )}

            {meta && <Glance meta={meta} tags={g.tags} />}
            {data.compat && <CompatSection c={data.compat} v={cv} />}
            {meta && <LanguagesSection l={meta.languages} declared={meta.languages_declared} listings={listings} />}
            {(live || soon) && <DevlogSection slug={slug} />}

            <section className="stack l" id="reviews">
              <SectionHead title={t('Ratings and reviews', '评分与评价')} note={g.rating_count ? <Verdict g={g} full /> : undefined} />
              {canReview ? (
                <Card pad>
                  <b>{data.my_review ? t('Your review', '你的评价') : t('Rate this game', '为这款游戏评分')}</b>
                  <div className="rate" role="radiogroup" aria-label={t('Rating', '评分')}>{[1, 2, 3, 4, 5].map((n) => <button key={n} role="radio" aria-checked={rating === n} aria-label={`${n}`} className={n <= rating ? 'on' : ''} onClick={() => setRating(n)}><Star /></button>)}</div>
                  <Textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={2000} placeholder={t('What did you like? What would make it better? (optional)', '喜欢哪些地方？哪里还可以更好？（选填）')} />
                  <div><Button variant="primary" disabled={!rating || busy === 'review'} onClick={review}>{data.my_review ? t('Update review', '更新评价') : t('Post review', '发布评价')}</Button></div>
                </Card>
              ) : !data.is_owner && <p className="mute">{!user ? <><Link to={loginUrl()} className="sig">{t('Sign in', '登录')}</Link> {t('and play to leave a review.', '并游玩后即可评价。')}</> : t('Play for at least {n} seconds to leave a review.', '游玩至少 {n} 秒后即可评价。', { n: config.settings.play_min_seconds })}</p>}
              <ReviewsList slug={slug} initial={data.reviews} total={data.reviews_total ?? data.reviews.length} owner={!!data.is_owner || user?.role === 'admin'} onChange={reload} />
            </section>
            {live && <LevelsSection slug={slug} owner={!!data.is_owner || user?.role === 'admin'} settings={settingsTo} onPlay={(id) => { levelRef.current = id; joinRef.current = null; watchRef.current = null; if (url) { setUrl(null); setTimeout(() => startRef.current(), 50); } else startRef.current(); window.scrollTo({ top: 0, behavior: 'smooth' }); }} />}
            {live && <ClipsSection slug={slug} owner={!!data.is_owner} off={!!data.clips_off} settings={settingsTo} />}
            {live && <CommunityBoard slug={slug} settings={settingsTo} />}
            {take && <ClipSaveDialog slug={slug} take={take} onClose={() => setTake(null)} />}
            {user && live && !data.is_owner && <ReportGame slug={slug} />}
          </div>

          <aside className="stack l gp-side">
            <StatGrid>
              <Stat label={t('Plays', '游玩次数')} value={num(g.plays)} />
              <Stat label={t('Playing now', '正在玩')} value={num(g.playing || 0)} tone={g.playing ? 'accent' : undefined} />
              <Stat label={t('Time played', '累计时长')} value={playTime(g.minutes * 60)} />
              <Stat label={t('Rating', '评分')} value={g.rating != null ? `★ ${g.rating.toFixed(1)}` : '—'} />
            </StatGrid>
            {user && live && <MyProgress slug={slug} playing={!!url} />}
            {live && <Achievements slug={slug} playing={!!url} />}
            {live && <ShareCard slug={slug} title={title} />}
            <Card title={t('What players think', '玩家怎么看')} aside={count(g.rating_count, 'rating', 'ratings', '个评分')} pad>
              <div className="dist">{[5, 4, 3, 2, 1].map((n) => <div key={n}><span>{n}★</span><i><b style={{ width: `${total ? (data.rating_dist[n - 1] / total) * 100 : 0}%` }} /></i><span className="num">{data.rating_dist[n - 1]}</span></div>)}</div>
            </Card>
            <Card title={t('Details', '详细信息')} pad>
              <KeyValue items={[
                [t('Rarity', '稀有度'), <span className="rar-pill sm" title={rarityHint()}>{R.name()}</span>],
                [t('Version', '版本'), <span className="mono">v{g.version ?? '—'}</span>],
                [t('Updated', '更新于'), date(g.updated_at)],
                [t('Released', '发布于'), date(g.published_at)],
                ...(meta ? [[t('Languages', '语言'), <a href="#languages" className="sig">{meta.languages.supported.length === 1 ? t('1 language', '1 种语言') : t('{n} languages', '{n} 种语言', { n: meta.languages.supported.length })}</a>] as [string, ReactNode]] : []),
                [t('Runs on', '运行平台'), data.compat ? <a href="#compatibility" className="sig">{t('See compatibility', '查看兼容性')}</a> : t('Any modern browser', '任意现代浏览器')],
              ]} />
            </Card>
            {g.open_implementation && <p className="dim fs-sm">{t('Open implementation: its creator shares how it is built as a build skill, never its code.', '开放实现：作者以构建技能的形式分享它的制作方式，但不包括代码。')} <Link to={`/creator-store/${g.slug}`} className="sig">{g.skill_price_cents > 0 ? t('Get the build skill', '获取构建技能') : t('Copy the build skill', '复制构建技能')} →</Link></p>}
          </aside>
        </div>
        {giftMode && <GiftDialog mode={giftMode.mode} preselect={giftMode.to} slug={g.slug} title={title} cents={g.price_cents} gift={data.gift} onClose={() => setGiftMode(null)} onDone={reload} />}
        <MoreFrom owner={g.owner_id} author={g.author} slug={g.slug} />
        <MoreLike tag={genre} slug={g.slug} />
      </div>
    </div>
  );
}

const GiftIcon = () => <svg className="ico gp-gift-ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="8" width="14" height="9" rx="1" /><path d="M2.5 5.5h15V8h-15zM10 5.5V17M10 5.5C8.5 2.5 5.5 2.8 6 4.6c.3 1 2.4.9 4 .9M10 5.5c1.5-3 4.5-2.7 4-.9-.3 1-2.4.9-4 .9" /></svg>;

/**
 * The Buy button of a paid game when gifts are on: one button that opens a short menu, "Buy for myself" or "Ask a friend
 * to gift it". A menu button (aria-haspopup): Enter, Space or Arrow Down open it on the first item, the arrows move,
 * Escape closes it and returns to the button, Tab or a click elsewhere closes it.
 */
function BuyMenu({ label, price: amount, disabled, onBuy, onAsk }: { label: ReactNode; price: string; disabled?: boolean; onBuy: () => void; onAsk: () => void }) {
  const [open, setOpen] = useState(false), box = useRef<HTMLDivElement>(null), btn = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]') || [])];
  useEffect(() => {
    if (!open) return;
    items()[0]?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('touchstart', away);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('touchstart', away); };
  }, [open]);
  const close = (refocus = true) => { setOpen(false); if (refocus) btn.current?.focus(); };
  const keys = (e: ReactKeyboardEvent) => {
    const all = items(), i = all.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === 'ArrowDown' ? (i + 1) % all.length : e.key === 'ArrowUp' ? (i - 1 + all.length) % all.length : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : -1;
    if (to >= 0) { e.preventDefault(); all[to].focus(); } else if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Tab') close(false);
  };
  const pick = (f: () => void) => () => { close(false); f(); };
  return <div className="buy-menu" ref={box}>
    <button ref={btn} type="button" className={'btn btn-primary btn-lg btn-block buy-menu-btn' + (open ? ' on' : '')} disabled={disabled} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)} onKeyDown={(e) => { if (e.key === 'ArrowDown' && !open) { e.preventDefault(); setOpen(true); } }}>
      <span>{label}</span><span className="buy-menu-caret" aria-hidden="true" />
    </button>
    {open && <div ref={menu} className="buy-menu-list surface-float" role="menu" aria-label={t('Buy game', '购买游戏')} onKeyDown={keys}>
      <button type="button" role="menuitem" onClick={pick(onBuy)}><b>{t('Buy for myself', '为自己购买')}</b><span>{t('{price}, goes straight to your library', '{price}，直接加入你的游戏库', { price: amount })}</span></button>
      <button type="button" role="menuitem" onClick={pick(onAsk)}><b>{t('Ask a friend to gift it', '请好友赠送')}</b><span>{t('Send a request to a friend', '向好友发送请求')}</span></button>
    </div>}
  </div>;
}

/** Gift requests open on this game, either way, in one quiet line each. */
function GiftRequests({ gift, locked, onGive }: { gift: GameGift; locked: boolean; onGive: (to: string) => void }) {
  const names = (l: GameGift['asked']) => l.map((a) => a.friend.name).join(', ');
  if (!gift.asked_by.length && !(locked && gift.asked.length)) return null;
  return <div className="gp-asks">
    {gift.asked_by.length > 0 && <p className="gp-ask in"><GiftIcon /><span className="grow">{gift.asked_by.length === 1 ? t('{name} asked you for this game', '{name} 请你赠送这款游戏', { name: gift.asked_by[0].friend.name }) : t('{names} asked you for this game', '{names} 请你赠送这款游戏', { names: names(gift.asked_by) })}</span><button type="button" className="linkish" onClick={() => onGive(gift.asked_by[0].friend.id)}>{t('Gift it', '赠送')}</button></p>}
    {locked && gift.asked.length > 0 && <p className="gp-ask"><span className="grow">{t('You asked {names}.', '你已向 {names} 发出请求。', { names: names(gift.asked) })}</span><Link to="/gifts">{t('Gifts', '礼物')}</Link></p>}
  </div>;
}

/** "Report this game": something players should not be shown (a fake sign-in, a request for payment details, someone
    else's work). Goes to the platform's admins with the game's other flags. */
function ReportGame({ slug }: { slug: string }) {
  const { act, busy } = useAct();
  const [open, setOpen] = useState(false), [reason, setReason] = useState(''), [detail, setDetail] = useState(''), [sent, setSent] = useState(false);
  if (sent) return <p className="mute fs-sm">{t('Thanks. The platform team will look at your report.', '感谢，平台团队会查看你的举报。')}</p>;
  if (!open) return <p className="fs-sm"><button type="button" className="sig" onClick={() => setOpen(true)}>{t('Report this game', '举报这款游戏')}</button></p>;
  const send = () => act('report', async () => { await api(`/games/${slug}/report`, { body: { reason, detail } }); setSent(true); });
  return (
    <Card pad>
      <b>{t('Report this game', '举报这款游戏')}</b>
      <Select value={reason} onChange={(e) => setReason(e.target.value)} aria-label={t('What is wrong?', '有什么问题？')}>
        <option value="">{t('What is wrong?', '有什么问题？')}</option>
        <option value="phishing">{t('It asks for my password or payment details', '它索要我的密码或付款信息')}</option>
        <option value="malicious">{t('It does something harmful or sends me somewhere else', '它有害，或把我带到别的地方')}</option>
        <option value="stolen">{t('It copies someone else\'s work', '它抄袭了别人的作品')}</option>
        <option value="offensive">{t('Its content is offensive or not as rated', '内容冒犯，或与年龄分级不符')}</option>
        <option value="broken">{t('It does not work', '无法正常运行')}</option>
        <option value="low_effort">{t('It is low effort: barely a game, or a near copy of another', '粗制滥造：几乎算不上游戏，或与其他游戏几乎相同')}</option>
        <option value="other">{t('Something else', '其他问题')}</option>
      </Select>
      <Textarea value={detail} onChange={(e) => setDetail(e.target.value)} maxLength={1000} placeholder={t('What happened? (optional)', '发生了什么？（选填）')} />
      <div className="row"><Button variant="primary" disabled={!reason || busy === 'report'} onClick={send}>{t('Send report', '提交举报')}</Button><Button onClick={() => setOpen(false)}>{t('Cancel', '取消')}</Button></div>
    </Card>
  );
}

const REVIEWS_PER = 10;
function ReviewsList({ slug, initial, total, owner, onChange }: { slug: string; initial: any[]; total: number; owner: boolean; onChange: () => void }) {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<any[]>(initial);
  const [countTotal, setCountTotal] = useState(total);
  const [loading, setLoading] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => { setPage(1); setRows(initial); setCountTotal(total); }, [slug, initial, total]);
  useEffect(() => {
    if (page === 1) { setRows(initial); setCountTotal(total); return; }
    let live = true; setLoading(true);
    api<{ reviews: any[]; total: number }>(`/games/${encodeURIComponent(slug)}/reviews?page=${page}&per_page=${REVIEWS_PER}`)
      .then((r) => { if (live) { setRows(r.reviews); setCountTotal(r.total); } }, () => {})
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [slug, page, initial, total]);

  if (!countTotal && !rows.length) return <EmptyState compact title={t('No reviews yet', '还没有评价')}>{t('Be the first to say something.', '来做第一个吧。')}</EmptyState>;
  const go = (p: number) => { setPage(p); box.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  return (
    <div ref={box}>
      <div className="reviews" aria-busy={loading}>{rows.map((r: any, i: number) => (
        <div className="review" key={`${page}-${i}`}>
          <div className="row"><span className="rv-avatar">{String(r.name || '?').slice(0, 1).toUpperCase()}</span>{r.profile ? <Link to={`/u/${encodeURIComponent(r.profile)}`} className="rv-name"><b>{r.name}</b></Link> : <b>{r.name}</b>}{r.mine && <Badge dot={false}>{t('You', '你')}</Badge>}<span className={'rv-score' + (r.rating >= 4 ? ' up' : r.rating <= 2 ? ' down' : '')}>{r.rating >= 4 ? '▲' : r.rating <= 2 ? '▼' : '◆'} {r.rating}/5</span><span className="dim right fs-sm">{ago(r.at)}</span></div>
          {r.body && <p className="prose">{r.body}</p>}
          <ReviewReply slug={slug} rid={r.rid} reply={r.reply} owner={owner} onDone={onChange} />
        </div>))}</div>
      <ListPager page={page} total={countTotal} perPage={REVIEWS_PER} onPage={go} />
    </div>
  );
}

/** A game's page while it loads: the crumbs and title, the stage and the panel beside it, the sections under them
 *  and the side column, in the loaded page's own classes, with the words and figures still outlines. */
export const GameSkeleton = () => (
  <Skeleton className="gpage">
    <div className="wrap page">
      <SkCrumbs n={3} />
      <div className="gp-top">
        <div className="stage sk-stage" />
        <aside className="gp-cap">
          <header className="gp-head"><h1><SkT w="min(320px, 90%)" /></h1><p className="lede"><SkT w="min(260px, 95%)" /></p></header>
          <div className="gp-buy surface">
            <div className="gp-buy-top">
              <div className="gp-price-row"><span className="gp-price"><SkT w={70} /></span></div>
              <div className="gp-buy-act"><SkBtn size="lg" w={150} /></div>
            </div>
            <div className="gp-pills"><Sk kind="tag" className="sk-badge" style={{ width: 132 }} /><Sk kind="tag" className="sk-badge" style={{ width: 120 }} /></div>
            <p className="gp-fine"><span>{t('Runs in your browser. Nothing to install.', '在浏览器中运行，无需安装。')}</span></p>
          </div>
          <dl className="gp-facts">{[t('Players say', '玩家评价'), t('Released', '发布'), t('Creator', '创作者')].map((l, k) => <div key={k}><dt>{l}</dt><dd><SkT w={[96, 84, 132][k]} /></dd></div>)}</dl>
          <div className="gp-tags"><Sk kind="tag" className="sk-badge" /><Sk kind="tag" className="sk-badge" /></div>
          <div className="seal"><i aria-hidden="true"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.3 5 8.6l4.5-5" /></svg></i><b>{t('Verified playable', '已验证可玩')}</b><span>{t('Every game here was run in a real browser and checked for playability before it went live.', '这里的每款游戏在上线前都在真实浏览器中运行并通过了可玩性验证。')}</span></div>
        </aside>
      </div>
      <div className="gp">
        <div className="stack xl">
          <section className="stack l"><SectionHead title={t('About this game', '关于这款游戏')} /><div className="prose"><p><SkLines lines={4} /></p></div></section>
          <section className="stack l glance"><h2 className="compat-title">{t('At a glance', '速览')}</h2><dl className="glance-grid">{[t('Genre', '类型'), t('Age rating', '年龄分级'), t('Players', '玩家'), t('Session', '单局时长'), t('Progress', '进度'), t('Accessibility', '无障碍')].map((l, k) => <div key={k}><dt>{l}</dt><dd><SkT w={[90, 70, 64, 76, 110, 70][k]} /></dd></div>)}</dl></section>
          <section className="stack l"><SectionHead title={t('Ratings and reviews', '评分与评价')} note={<SkT w={110} />} /><p className="mute"><SkT w={240} /></p></section>
        </div>
        <aside className="stack l gp-side">
          <StatGrid>{[t('Plays', '游玩次数'), t('Playing now', '正在玩'), t('Time played', '累计时长'), t('Rating', '评分')].map((l, k) => <Stat key={k} label={l} value={<SkT w={[52, 22, 64, 48][k]} />} />)}</StatGrid>
          <Card title={t('Share', '分享')} pad><div className="stack s"><div className="row wrap-row"><SkBtn size="sm" w={86} /><SkBtn size="sm" w={66} /></div><div className="share-to fs-sm"><SkT w="80%" /></div></div></Card>
          <Card title={t('What players think', '玩家怎么看')} aside={<SkT w={60} />} pad><div className="dist">{[5, 4, 3, 2, 1].map((n) => <div key={n}><span>{n}★</span><i /><span className="num"><SkT w={10} /></span></div>)}</div></Card>
          <Card title={t('Details', '详细信息')} pad><dl className="kv">{[t('Rarity', '稀有度'), t('Version', '版本'), t('Updated', '更新于'), t('Released', '发布于'), t('Runs on', '运行平台')].map((l, k) => <div key={k}><dt>{l}</dt><dd><SkT w={[44, 22, 84, 84, 110][k]} /></dd></div>)}</dl></Card>
        </aside>
      </div>
      <SkShelf bare note={0} />
      <SkShelf bare note={0} />
    </div>
  </Skeleton>
);

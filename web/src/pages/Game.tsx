// HearthCade 2027 · Key Colour Game Detail Page (`/g/:slug`)
// - Key Colour hero split (.pl-gh): live Stage left + solid Key Colour buy/play panel right.
// - Sticky pill section tabs (.pl-gtabs) + 2-column layout (.pl-cols).
// - Reviews section (.pl-score + .pl-review + FIXED thumbs-up/thumbs-down segmented review writer).
// - Preserves 100% of real play clock, trial, isolation, mature gate, compat gate, gifts, coupons,
//   bundles, wishlist, collections, devlogs, achievements, clips, levels, community board, and reporting.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { usePlayClock } from '../play-clock';
import { guestQuestionSettled } from '../account-sync';
import { ago, api, ApiError, blurb, needsIsolation, useIsolation, clock, count, date, Fail, genreName, Link, local, shown, loginUrl, markSeen, matureName, navigate, num, playTime, price, query, RARITY, rarity, rarityHint, rememberPlay, saleEnds, saleOn, t, getLang, trialLabel, useAct, useApp, useData, Verdict } from '../lib';
import { Badge, BrandMark, Button, Card, EmptyState, Icon, keyColorFor, keyStyle, wordFit, KeyValue, ListPager, Notice, PlayButton, Select, setDocumentKeyColor, Textarea } from '../ui';
import { SkShelf } from '../skeletons';
import { Sk, SkBtn, SkLines, Skeleton, SkT } from '../ui/skeleton';
import { MoreFrom, MoreLike, SectionHead } from '../store';
import { creatorPath, FollowButton } from '../follow';
import { CompatGate, CompatPill, CompatSection, useCompat } from '../compat-ui';
import { Stage, withPlayLang, type StageCtl } from '../player';
import { encodeJoin, onLaunch, onWatch, setActivity, takeWatchTicket } from '../social';
import { useInstallHold } from '../install-tip';
import { AgeBadge, ageLabel, Glance, LangPill, LanguagesSection, playersText, type GameMeta } from '../meta-ui';
import type { Lang } from '../lib';
import { offeredListings } from '../languages';
import { legalTitle } from './Legal';
import { OPERATOR } from '../operator';
import { RefundBox, type RefundState } from '../refund-ui';
import { VerifyEmailDialog } from '../confirm';
import { GiftDialog, type GameGift } from '../gift-ui';
import { useBuyConsent } from '../buy-consent';
import { DevlogSection } from '../devlog-ui';
import { ShareCard } from '../share-ui';
import { ComingSoonPanel, WishButton } from '../wishlist-ui';
import { CouponField, type Applied } from '../coupon-ui';
import { BundleLines, type BundleLine } from '../bundle-ui';
import { AddToList } from '../collection-ui';
import { CommunityBoard, ReviewReply } from '../community-ui';
import { TranslatableText } from '../translate-ui';
import { ClipSaveDialog, ClipsSection } from '../clip-ui';
import { ClipRings } from '../clip-uploads';
import { LevelsSection } from '../level-ui';
import { JamBadgesList, localizedLabel, type JamBadge } from '../jam-badges';
import type { ClipTake } from '../player';
import { canReviewPaidGame, effectivePayCents } from '../../../src/contracts/commerce.ts';

export { Stage } from '../player';

// Wide play: while a game plays on a wide screen, the buy card can fold away to one round button so the game takes the page's
// whole width (not fullscreen: the page, its header and the game's own menu stay). The choice is kept on this device and
// applies to every game; narrow screens stack the card under the game already, so they never fold it.
const WIDE_KEY = 'hc.play.wide';
const WIDE_MQ = '(min-width: 961px)';
function useWidePlay(): [boolean, (on: boolean) => void, boolean] {
  const [on, setOn] = useState(() => { try { return localStorage.getItem(WIDE_KEY) === '1'; } catch { return false; } });
  const [roomy, setRoomy] = useState(() => typeof matchMedia !== 'function' || matchMedia(WIDE_MQ).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const m = matchMedia(WIDE_MQ), f = () => setRoomy(m.matches);
    m.addEventListener?.('change', f); return () => m.removeEventListener?.('change', f);
  }, []);
  const set = useCallback((x: boolean) => { setOn(x); try { localStorage.setItem(WIDE_KEY, x ? '1' : '0'); } catch { /* private mode */ } }, []);
  return [on, set, roomy];
}
/** Record: a ring with a dot. */
const RecIcon = () => (
  <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3.6" fill="currentColor" stroke="none" /></svg>
);
/** A window with its right-hand panel: filled when the panel shows, empty when it is folded away. */
const PanelIcon = ({ open }: { open: boolean }) => (
  <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="M14.5 4.5v15" />
    {open && <path d="M14.5 5h3a2.5 2.5 0 0 1 2.5 2.5v9a2.5 2.5 0 0 1-2.5 2.5h-3z" fill="currentColor" opacity=".35" stroke="none" />}
  </svg>
);

function useNarrow(mq = '(max-width: 1040px)'): boolean {
  const [narrow, setNarrow] = useState(() => typeof matchMedia === 'function' && matchMedia(mq).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const m = matchMedia(mq), f = () => setNarrow(m.matches);
    f();
    m.addEventListener?.('change', f);
    return () => m.removeEventListener?.('change', f);
  }, [mq]);
  return narrow;
}

function NearView({ eager, rootMargin = '600px 0px', children }: { eager?: boolean; rootMargin?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shownView, setShownView] = useState(!!eager);
  useEffect(() => { if (eager) setShownView(true); }, [eager]);
  useEffect(() => {
    if (shownView) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setShownView(true); return; }
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) { setShownView(true); io.disconnect(); }
    }, { rootMargin });
    io.observe(el);
    return () => io.disconnect();
  }, [shownView, rootMargin]);
  return shownView ? <>{children}</> : <div ref={ref} style={{ height: 1 }} aria-hidden="true" />;
}

type GameTab = 'about' | 'reviews' | 'community' | 'more';
function hashTab(): GameTab {
  const h = typeof location !== 'undefined' ? location.hash.slice(1) : '';
  return h === 'reviews' || h === 'community' || h === 'more' ? h : 'about';
}
function GameTabs({ liveStatus, slug, onJump }: { liveStatus: boolean; slug: string; onJump: () => void }) {
  const [activeTab, setActiveTab] = useState<GameTab>(hashTab);
  const tabLockRef = useRef(0);
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  const pickTab = (id: GameTab) => { onJump(); setActiveTab(id); tabLockRef.current = Date.now() + 800; };
  useEffect(() => { setActiveTab(hashTab()); }, [slug]);

  useEffect(() => {
    const ids: GameTab[] = liveStatus ? ['about', 'reviews', 'community', 'more'] : ['about', 'reviews', 'more'];
    const onHash = () => { onJumpRef.current(); setActiveTab(hashTab()); };
    window.addEventListener('hashchange', onHash);
    if (typeof IntersectionObserver === 'undefined') return () => window.removeEventListener('hashchange', onHash);

    const seen = new Map<GameTab, boolean>();
    const tops = new Map<GameTab, number>();
    let atBottom = false;
    const compute = () => {
      if (Date.now() < tabLockRef.current) return;
      if (atBottom) { setActiveTab(ids[ids.length - 1]); return; }
      for (const id of ids) {
        if (seen.get(id)) { setActiveTab(id); return; }
      }
      let cur = ids[0];
      for (const id of ids) {
        const top = tops.get(id);
        if (top !== undefined && top <= 176) cur = id;
      }
      setActiveTab(cur);
    };

    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = e.target.id as GameTab;
        seen.set(id, e.isIntersecting);
        tops.set(id, e.boundingClientRect.top);
      }
      compute();
    }, { rootMargin: '-164px 0px -45% 0px', threshold: 0 });
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    }

    const endEl = document.querySelector('[data-game-end]');
    const endIo = endEl ? new IntersectionObserver((entries) => {
      atBottom = entries.some((e) => e.isIntersecting);
      compute();
    }, { threshold: 0 }) : null;
    if (endEl && endIo) endIo.observe(endEl);

    return () => {
      io.disconnect();
      endIo?.disconnect();
      window.removeEventListener('hashchange', onHash);
    };
  }, [liveStatus, slug]);

  return (
    <nav className="pl-gtabs" aria-label={t('Game sections', '游戏页导航')}>
      <a href="#about" aria-current={activeTab === 'about' ? 'true' : undefined} onClick={() => pickTab('about')}>{t('About', '介绍')}</a>
      <a href="#reviews" aria-current={activeTab === 'reviews' ? 'true' : undefined} onClick={() => pickTab('reviews')}>{t('Reviews', '评价')}</a>
      {liveStatus && <a href="#community" aria-current={activeTab === 'community' ? 'true' : undefined} onClick={() => pickTab('community')}>{t('Community', '社区')}</a>}
      <a href="#more" aria-current={activeTab === 'more' ? 'true' : undefined} onClick={() => pickTab('more')}>{t('More', '更多')}</a>
    </nav>
  );
}

function MyProgress({ slug, playing }: { slug: string; playing: boolean }) {
  const { act, busy } = useAct();
  const { data, reload } = useData<any>(`/games/${encodeURIComponent(slug)}/progress`);
  const [sure, setSure] = useState(false);
  const wasPlaying = useRef(playing);
  useEffect(() => {
    if (wasPlaying.current && !playing) void reload();
    wasPlaying.current = playing;
  }, [playing, reload]);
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
        ? <div className="hc-row wrap"><span className="hc-mute fs-sm grow">{t('Delete your saves, stats and scores in this game?', '删除你在这款游戏中的存档、统计和分数？')}</span><Button size="sm" variant="ghost" onClick={() => setSure(false)}>{t('Cancel', '取消')}</Button><Button size="sm" variant="danger" onClick={reset} disabled={busy === 'reset'}>{t('Reset', '重置')}</Button></div>
        : <div><Button size="sm" variant="ghost" onClick={() => setSure(true)}>{t('Reset my progress', '重置我的进度')}</Button></div>)}
    </Card>
  );
}

interface Ach { id: string; name: string; description: string; hidden: boolean; unlocked_at: number | null; percent: number; stat?: string; goal?: number }
function Achievements({ slug, playing }: { slug: string; playing: boolean }) {
  const { data, reload } = useData<{ achievements: Ach[]; total: number; unlocked: number; players: number }>(`/games/${encodeURIComponent(slug)}/achievements?lang=${getLang()}`);
  const [all, setAll] = useState(false);
  const wasPlaying = useRef(playing);
  useEffect(() => {
    if (wasPlaying.current && !playing) void reload();
    wasPlaying.current = playing;
  }, [playing, reload]);
  if (!data || !data.total) return null;
  const list = [...data.achievements].sort((a, b) => (b.unlocked_at || 0) - (a.unlocked_at || 0) || b.percent - a.percent);
  const shownList = all ? list : list.slice(0, 6);
  return (
    <Card title={t('Achievements', '成就')} aside={<span className="dim fs-sm">{data.unlocked ? t('{n} of {total} unlocked', '已解锁 {n}/{total}', { n: data.unlocked, total: data.total }) : count(data.total, 'achievement', 'achievements', '个成就')}</span>} pad>
      {data.unlocked > 0 && <div className="hc-meter"><i style={{ '--w': `${Math.round((data.unlocked / data.total) * 100)}%`, background: 'var(--key)' } as CSSProperties} /></div>}
      <div className="hc-col" style={{ gap: 8 }}>
        {shownList.map((a) => (
          <div key={a.id} className={'ach-card' + (a.unlocked_at ? '' : ' locked')} style={{ padding: '10px 12px', background: 'var(--fill)' }}>
            <span className="ach-ic" aria-hidden="true" style={{ width: 38, height: 38, borderRadius: 12 }}>
              <Icon kind={a.unlocked_at ? 'trophy' : 'lock'} />
            </span>
            <span className="grow" style={{ minWidth: 0 }}>
              <b style={{ display: 'block', fontSize: 14 }}>{a.name || t('Hidden achievement', '隐藏成就')}</b>
              <span className="hc-mute fs-xs">{a.description || (a.hidden && !a.unlocked_at ? t('Keep playing to find it.', '继续游玩来发现它。') : '')}</span>
            </span>
            {data.players > 0 && <span className="hc-faint fs-xs hc-num">{a.percent}%</span>}
          </div>
        ))}
      </div>
      {list.length > 6 && <div><Button size="sm" variant="ghost" onClick={() => setAll(!all)}>{all ? t('Show fewer', '收起') : t('Show all {n}', '显示全部 {n} 个', { n: list.length })}</Button></div>}
    </Card>
  );
}

function MatureGate({ cats, onConfirm, onCancel }: { cats: string[]; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className="hc-surface hc-pad hc-col" role="alertdialog" aria-modal="true" style={{ maxWidth: 420, textAlign: 'center', justifyItems: 'center', color: 'var(--text)' }}>
      <AgeBadge age={18} />
      <h3 className="hc-h3">{t('Adults only', '仅限成人')}</h3>
      <div className="hc-row wrap" style={{ justifyContent: 'center', gap: 6 }}>{cats.map((c) => <Badge key={c} tone="bad">{matureName(c)}</Badge>)}</div>
      <p className="hc-mute hc-small">{t('Its creator declared that this game contains content for adults only. Continue only if you are 18 or older and want to see it.', '作者声明这款游戏包含仅限成人的内容。仅当你已年满 18 岁并希望观看这些内容时才继续。')}</p>
      <div className="hc-row wrap" style={{ justifyContent: 'center' }}><Button size="sm" variant="ghost" onClick={onCancel}>{t('Go back', '返回')}</Button><Button size="sm" variant="ink" onClick={onConfirm}>{t('I am 18 or older, continue', '我已年满 18 岁，继续')}</Button></div>
    </div>
  );
}

const withJoin = (u: string, j: string | null) => { if (!j) return u; try { const x = new URL(u, location.href); x.searchParams.set('gcp_join', j); return x.toString(); } catch { return u; } };
const withLevel = (u: string, l: string | null) => { if (!l) return u; try { const x = new URL(u, location.href); x.searchParams.set('gcp_level', l); return x.toString(); } catch { return u; } };
const withWatch = (u: string, w: string | null, ticket: string | null = null) => { if (!w) return u; try { const x = new URL(u, location.href); x.searchParams.set('gcp_watch', w); if (ticket) x.searchParams.set('gcp_watch_ticket', ticket); return x.toString(); } catch { return u; } };
const withLang = (u: string, cont = false) => { const l = withPlayLang(u); if (!cont) return l; try { const x = new URL(l, location.href); x.searchParams.set('gcp_continue', '1'); return x.toString(); } catch { return l; } };

export function resumeLine(c: { last_played: number; saved_at: number | null; resume: { label: string; detail?: string } | null }) {
  return c.resume ? [c.resume.label, c.resume.detail].filter(Boolean).join(' · ') : t('Saved {time}', '{time}存档', { time: ago(c.saved_at || c.last_played) });
}

export function Game({ slug }: { slug: string }) {
  const { user, toast, config, refresh } = useApp(), { busy, act } = useAct();
  const ref = useRef(['share', 'embed'].includes(query().get('ref') || '') ? query().get('ref') : null).current;
  const { data, error, loading, reload } = useData<any>(`/games/${encodeURIComponent(slug)}${ref ? `?ref=${ref}` : ''}`);
  useIsolation(data?.isolated);
  // one store page visit for the creator's store funnel: the page load itself is read only, so the visit is reported
  // apart. The server counts one per visitor and game every 6 hours, and never the owner's own or a crawler's.
  useEffect(() => { void api(`/games/${encodeURIComponent(slug)}/view`, { body: ref ? { ref } : {} }).catch(() => {}); }, [slug, ref]);

  // Recolour `:root --key` so the dock orb & meters match this game's key colour
  useEffect(() => { setDocumentKeyColor(keyColorFor(slug, data?.game?.key_color)); }, [slug, data?.game?.key_color]);

  const [wished, setWished] = useState(false);
  useEffect(() => { setWished(!!data?.wished); }, [data?.wished]);
  useEffect(() => { if (data?.game?.title) document.title = `${data.game.title} · ${config.settings.brand_name}`; }, [data?.game?.title, config.settings.brand_name]);

  const liveStatus = data?.game?.status === 'live';
  const narrow = useNarrow();
  const [eagerAll, setEagerAll] = useState(() => !!(typeof location !== 'undefined' && (location.hash || query().get('thread'))));
  useEffect(() => { setEagerAll(!!(typeof location !== 'undefined' && (location.hash || query().get('thread')))); }, [slug]);
  const revealAll = useCallback(() => setEagerAll(true), []);

  const [url, setUrl] = useState<string | null>(null), stage = useRef<StageCtl>(null), session = useRef<string | null>(null), ticket = useRef<string | null>(null);
  const pendingLaunch = useRef<{ slug: string; key: string; at: number } | null>(null);
  const [giftMode, setGiftMode] = useState<{ mode: 'give' | 'ask'; to?: string } | null>(null);
  const [verifyEmail, setVerifyEmail] = useState(false);
  const [coupon, setCoupon] = useState<Applied | null>(null);
  const consent = useBuyConsent();
  const [take, setTake] = useState<ClipTake | null>(null);
  useInstallHold(!!url || busy === 'play');
  const [widePref, setWidePref, roomy] = useWidePlay();
  const [recording, setRecording] = useState(false);
  const wide = widePref && roomy && !!url;
  const setWide = (x: boolean) => { setWidePref(x); requestAnimationFrame(() => document.querySelector('.pl-gh')?.scrollIntoView({ block: 'start', behavior: 'smooth' })); };

  const [rating, setRating] = useState(5), [body, setBody] = useState('');
  const cv = useCompat(data?.compat), [gate, setGate] = useState(false);
  const [adultOk, setAdultOk] = useState(false), [adultGate, setAdultGate] = useState(false);
  const [trialEnd, setTrialEnd] = useState<number | null>(null), [tick, setTick] = useState(0), [trialDone, setTrialDone] = useState(false);
  const tv = useRef(query().get('tv') === '1').current;
  const quitGame = useCallback(() => { setUrl(null); setTrialEnd(null); if (tv) { navigate('/tv'); return; } void reload(); }, [reload, tv]);

  const [playingAs, setPlayingAs] = useState<{ id: string; name: string; guest: boolean } | null>(null);
  const [ended, setEnded] = useState<string | null>(null), restarted = useRef(0), startRef = useRef<() => void>(() => {});
  const closeFor = useCallback((reason: string) => {
    if (document.fullscreenElement) void document.exitFullscreen();
    setUrl(null); setTrialEnd(null); setPlayingAs(null); setEnded(reason); void reload();
  }, [reload]);
  const onSessionEnded = useCallback((reason: string) => {
    if (reason === 'expired' && Date.now() - restarted.current > 60000) { restarted.current = Date.now(); setUrl(null); setTimeout(() => startRef.current(), 50); return; }
    void refresh().catch(() => {}); closeFor(reason);
  }, [closeFor, refresh]);
  // the platform refused the page's play-clock check-in: the session is over (refunded, signed out), whatever the game does
  usePlayClock(url ? session.current : null, url ? ticket.current : null, () => onSessionEnded('ended'));
  useEffect(() => {
    if (url && playingAs && (playingAs.guest ? !!user : user?.id !== playingAs.id)) closeFor(playingAs.guest ? 'signed_in' : 'signed_out');
  }, [user?.id, url, playingAs, closeFor]); // eslint-disable-line react-hooks/exhaustive-deps
  // The game is no longer this player's (refunded here or in another tab, or a disputed charge): a full session closes at
  // once. A free-trial session (trialEnd set) is the one way to play a game not owned, so it runs on to its end.
  useEffect(() => {
    if (url && data && data.game.price_cents > 0 && !data.owned && trialEnd === null && playingAs && !playingAs.guest) closeFor('not_owned');
  }, [data?.owned, url, trialEnd, playingAs, closeFor]); // eslint-disable-line react-hooks/exhaustive-deps
  const endTrial = useCallback(() => { if (document.fullscreenElement) void document.exitFullscreen(); setUrl(null); setTrialEnd(null); setTrialDone(true); void reload(); }, [reload]);
  useEffect(() => {
    if (trialEnd === null) return;
    const i = setInterval(() => { setTick((n) => n + 1); if (Date.now() >= trialEnd + 4000) endTrial(); }, 1000);
    return () => clearInterval(i);
  }, [trialEnd, endTrial]);

  const pendingPaid = useRef<{ paid: string; gift: boolean; userId: string } | null>(null);
  useEffect(() => {
    if (!user) return;
    const fromUrl = query().get('paid');
    const pending = fromUrl
      ? { paid: fromUrl, gift: query().get('gift') === '1', userId: user.id }
      : pendingPaid.current?.userId === user.id ? pendingPaid.current : null;
    if (!pending) return;
    pendingPaid.current = pending;
    if (fromUrl) navigate(`/g/${slug}`, true);
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { paid, gift } = pending;
    // A payment method that settles later (a bank payment, some wallets) comes back unpaid: the game unlocks when Stripe
    // confirms it, so the page says so and asks again for a while instead of claiming the purchase is complete.
    const confirm = (tries: number): void => void api<{ result: string }>('/billing/confirm', { body: { session_id: paid } }).then((r) => {
      if (!live) return;
      if (r.result === 'unpaid') {
        if (tries === 0) toast(t('Your payment is still being processed. The game unlocks as soon as it goes through.', '你的付款仍在处理中，付款完成后游戏会立即解锁。'));
        if (tries < 12) timer = setTimeout(() => confirm(tries + 1), 10_000);
        else pendingPaid.current = null;
        return;
      }
      pendingPaid.current = null;
      toast(r.result === 'gift' ? t('Gift sent. Your friend can play it now, and you both got a notification.', '礼物已送出。好友现在就能游玩，你们双方都收到了通知。')
        : r.result === 'blocked_refunded' ? t('Paid purchases are not available in the country of your billing address, so your payment was refunded in full.', '你账单地址所在的国家或地区不提供付费购买，你的付款已全额退回。')
        : r.result === 'unavailable_refunded' ? t('This game stopped being for sale before your payment went through, so your payment was refunded in full.', '这款游戏在你付款完成前已停止销售，你的付款已全额退回。')
        : r.result === 'unavailable_refund_pending' ? t('This game stopped being for sale before your payment went through, so your payment is being refunded in full.', '这款游戏在你付款完成前已停止销售，你的付款正在全额退回。')
        : r.result === 'blocked_refund_pending' ? t('Paid purchases are not available in the country of your billing address, so your payment is being refunded in full.', '你账单地址所在的国家或地区不提供付费购买，你的付款正在全额退回。')
        : r.result === 'duplicate_refunded' ? (gift ? t('Your friend already had this game, so your payment was refunded in full.', '好友已拥有这款游戏，你的付款已全额退回。')
          : t('You already own this game, so this second payment was refunded in full.', '你已拥有这款游戏，本次重复付款已全额退回。'))
        : t('Purchase complete. Enjoy the game.', '购买成功，祝你玩得开心。'));
      void reload();
    }, (e) => { if (live) { pendingPaid.current = null; toast((e as Error).message, true); } });
    confirm(0);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [user?.id, slug]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { markSeen(slug); }, [slug]);

  const auto = useRef(query().get('play') === '1');
  const joinRef = useRef<string | null>(query().get('join'));
  const watchRef = useRef<string | null>(query().get('watch'));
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
  useEffect(() => {
    if (!tv) return;
    const back = (e: Event) => { if ((e as CustomEvent).detail?.button === 'back' && !url && !document.querySelector('[role=dialog]')) { e.preventDefault(); navigate('/tv'); } };
    window.addEventListener('gcp-pad', back); return () => window.removeEventListener('gcp-pad', back);
  }, [tv, url]);

  const playTitle = data?.game ? local(data.game, 'title') : undefined;
  useEffect(() => { setActivity(url && user && playingAs && !playingAs.guest && playTitle ? { slug, title: playTitle } : null); }, [url, user?.id, playingAs, slug, playTitle]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => setActivity(null), []);

  const wantCont = useRef(query().get('continue') !== '0');
  useEffect(() => {
    if (!auto.current || !data) return; auto.current = false;
    navigate(`/g/${slug}`, true);
    const g = data.game, playable = g.status === 'live' || !!data.playable, free = g.price_cents === 0 || data.owned, adultOnly = !!(data.mature?.length || g.mature?.length);
    const guest = !user && config.settings.require_login_to_play === false && g.price_cents === 0 && !adultOnly;
    if (!playable || !free) return;
    if (!user && !guest) { navigate(loginUrl(`/g/${slug}?play=1`), true); return; }
    // Just signed in: the "move guest progress" question is answered first, so a save the game writes at once can never
    // make the account's progress win over the guest's (src/session-binding.js claimGuest keeps what the account has).
    if (!adultOnly) void guestQuestionSettled(user?.id ?? null).then(() => startRef.current());
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (data?.my_review) { setRating(data.my_review.rating); setBody(data.my_review.body || ''); } }, [data?.my_review]);

  if (error && !data) {
    return error.status === 404
      ? <EmptyState icon="flag" title={t('This game is not available', '该游戏暂不可用')} action={<Button to="/" variant="ink">{t('Browse games', '浏览游戏')}</Button>}>{t('It may have been taken offline by its creator.', '它可能已被创作者下线。')}</EmptyState>
      : <Fail error={error} retry={reload} />;
  }
  if (loading && !data) return <GameSkeleton />;

  const g = data.game, live = g.status === 'live', playable = live || !!data.playable, paid = g.price_cents > 0, locked = paid && !data.owned;
  const settingsTo = data.is_owner ? `/console/p/${g.id}/community` : undefined;
  const soon = (live ? null : data.coming_soon) as { release_note: string | null } | null;
  const trial = locked ? data.trial as { minutes: number; used_seconds: number; remaining_seconds: number; over: boolean; email_confirmed?: boolean } | null : null;
  // a free trial needs a confirmed email (src/trials.ts): the code dialog comes first, then the trial starts
  const needsEmail = !!user && !!trial && !trial.over && trial.email_confirmed === false;
  const canTry = !!trial && !trial.over, leftMin = trial ? Math.max(1, Math.ceil(trial.remaining_seconds / 60)) : 0, fresh = !!trial && trial.used_seconds === 0;
  const left = trialEnd !== null ? Math.max(0, (trialEnd - Date.now()) / 1000) : 0; void tick;

  const mature: string[] = data.mature?.length ? data.mature : g.mature || [], adult = mature.length > 0;
  // guests play free games only, and never an adults-only one (src/routes/api/games.ts play)
  const guestOk = !user && config.settings.require_login_to_play === false && g.price_cents === 0 && !adult;
  const play = (confirmed = adultOk) => {
    if (!user && !guestOk) return navigate(loginUrl(`/g/${slug}?play=1`));
    if (adult && !confirmed) { setAdultGate(true); return; }
    if (user && cv?.verdict === 'no') { setGate(true); return; }
    if (needsEmail) { setVerifyEmail(true); return; }
    start(confirmed);
  };
  startRef.current = () => play();
  const confirmAdult = () => { setAdultOk(true); setAdultGate(false); play(true); };
  const start = (confirmed = adultOk) => {
    setGate(false);
    if (!user && !guestOk) return navigate(loginUrl(`/g/${slug}?play=1`));
    stage.current?.enterOnPhone();
    const cur = pendingLaunch.current;
    const launchKey = cur && cur.slug === slug && Date.now() - cur.at < 30_000
      ? cur.key
      : 'lk_' + (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(36).slice(2) + Date.now().toString(36));
    pendingLaunch.current = { slug, key: launchKey, at: Date.now() };
    void act('play', async () => {
      const r = await api<{ url: string; isolated?: boolean; session: string; clock?: string; trial?: { remaining_seconds: number }; player?: { id: string; name: string; guest: boolean } }>(`/games/${slug}/play`, { method: 'POST', body: { launch_key: launchKey, ...(adult ? { confirm_mature: confirmed } : {}) } })
        .catch((e) => {
          if (e instanceof ApiError && e.code === 'email_unverified') { pendingLaunch.current = null; stage.current?.exit(); setVerifyEmail(true); return null; }
          // a guest the platform asks to sign in (guest play switched off a moment ago, or a busy shared network)
          if (e instanceof ApiError && e.code === 'unauthenticated' && !user) { pendingLaunch.current = null; stage.current?.exit(); navigate(loginUrl(`/g/${slug}?play=1`)); return null; }
          throw e;
        });
      if (!r) return;
      pendingLaunch.current = null;
      if (needsIsolation(r.isolated)) return;
      session.current = r.session; ticket.current = r.clock || null; setTrialDone(false); setEnded(null); setPlayingAs(r.player || null);
      setTrialEnd(r.trial ? Date.now() + r.trial.remaining_seconds * 1000 : null);
      const j = joinRef.current, w = j ? null : watchRef.current, lv = j || w ? null : levelRef.current;
      joinRef.current = null; watchRef.current = null; levelRef.current = null;
      setUrl(withLevel(withWatch(withJoin(withLang(r.url, wantCont.current && !!data.continue && !j && !w && !lv), j), w, w ? takeWatchTicket(slug, w) : null), lv));
      rememberPlay({ slug: g.slug, title: g.title, cover: adult ? null : g.cover || g.screenshot || null, lang: g.lang, i18n: adult ? undefined : g.i18n });
    }).then((ok) => { if (!ok) stage.current?.exit(); });
  };
  const buy = async () => {
    if (!user) return navigate(loginUrl());
    // the buyer asks for access right away before Checkout opens (web/src/buy-consent.tsx)
    if (!(await consent.ask('game', title, price(payCents)))) return;
    void act('buy', async () => { const r = await api<{ url: string }>(`/games/${slug}/buy`, { body: { consent: true, ...(coupon ? { coupon: coupon.code } : {}) } }); location.href = r.url; });
  };
  const inLibrary = data.library as 'bought' | 'added' | null;
  const toggleLibrary = () => act('lib', async () => { await api(`/me/library/${slug}`, { method: inLibrary ? 'DELETE' : 'POST' }); await reload(); },
    inLibrary ? t('Removed from your library. Your progress is kept.', '已从游戏库移除，进度会保留。') : t('Added to your library.', '已加入游戏库。'));
  const review = () => act('review', async () => { await api(`/games/${slug}/reviews`, { body: { rating, body } }); await reload(); }, t('Thanks. Your review is saved.', '感谢，评价已保存。'));

  const totalRatings = data.rating_dist.reduce((a: number, b: number) => a + b, 0);
  const posPct = totalRatings ? Math.round(((data.rating_dist[3] + data.rating_dist[4]) / totalRatings) * 100) : null;
  const canReview = data.can_review ?? canReviewPaidGame({
    signedIn: !!user,
    isOwner: !!data.is_owner,
    priceCents: g.price_cents,
    purchased: data.purchased ?? g.price_cents <= 0,
    played: !!data.played,
    reviewRequiresPlay: !!config.settings.review_requires_play,
  });

  const meta = data.meta as GameMeta | null | undefined, listings = offeredListings(g.lang || 'en', Object.keys(g.listing_i18n || {}), null) as Lang[];
  const title = local(g, 'title'), tagline = blurb({ title, tagline: local(g, 'tagline') }), description = local(g, 'description'), controls = local(g, 'controls');
  const genre = g.tags?.[0] as string | undefined, R = RARITY[rarity(g)];
  const tryLabel = fresh || !user ? t('Try free · {minutes} min', '免费试玩 {minutes} 分钟', { minutes: trial?.minutes ?? 0 }) : t('Continue trial · {left} min', '继续试玩 · 剩 {left} 分钟', { left: leftMin });
  const cont = !locked && playable && user ? data.continue as { last_played: number; saved_at: number | null; resume: { label: string; detail?: string; progress?: number } | null } | null : null;
  const toStage = (c = true) => { wantCont.current = c; play(); document.querySelector('.stage')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); };
  const canGift = !!user && !!data.gift && !data.is_owner && !!config.payments;
  const offer = data.bundle_offer as { title: string; slug: string; percent_off: number; price_cents: number } | null;
  const payCents = coupon
    ? effectivePayCents(g.price_cents, coupon.price_cents, offer?.price_cents)
    : (data.pay_cents ?? effectivePayCents(g.price_cents, null, offer?.price_cents));
  // a paid game is for sale while its creator is active and not barred
  const canBuy = !!config.payments && data.for_sale !== false;
  const sale = saleOn(g);
  const ks = keyStyle(g.slug);

  const creatorCard = (cls: string) => (
    <div className={'hc-surface hc-pad hc-row ' + cls} style={{ gap: 14 }}>
      <Link to={creatorPath(g.owner_id)} className="hc-avatar" style={{ ...ks, width: 52, height: 52, fontSize: 20 }}>
        {String(g.author || '?').slice(0, 1).toUpperCase()}
      </Link>
      <div style={{ minWidth: 0, flex: 1 }}>
        <Link to={creatorPath(g.owner_id)} title={g.author}><b style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.author}</b></Link>
        <small className="hc-mute">{t('Creator', '开发者')}</small>
      </div>
      {!data.is_owner && <FollowButton id={g.owner_id} name={g.author} size="sm" quiet />}
    </div>
  );
  return (
    <div className="pl-main tight" style={ks}>
      {tv && <div><Button size="sm" variant="ghost" onClick={() => navigate('/tv')} data-pad-start>{t('Back to big screen', '返回大屏模式')}</Button></div>}

      {adult && (
        <Notice tone="bad" title={`${t('Adults only', '仅限成人')} · ${mature.map(matureName).join(' · ')}`}>
          {t('Its creator declared this content, and the platform checked it when the game was reviewed. You will be asked to confirm that you are 18 or older before it starts.', '作者已声明这些内容，平台在审核时也做了检查。开始游戏前，你需要确认自己已年满 18 岁。')}
        </Notice>
      )}
      {ended && !url && (
        <Notice tone="info" title={t('The game was closed', '游戏已关闭')} actions={ended === 'not_owned' || ended === 'unavailable' ? undefined : <Button size="sm" variant="ink" onClick={() => { setEnded(null); play(); }}>{t('Play again', '重新开始')}</Button>}>
          {ended === 'signed_in' ? t('You signed in, so the guest session ended. Play again to continue on your account.', '你已登录，访客会话已结束。重新开始即可在你的账号上继续。')
            : ended === 'signed_out' ? t('This browser signed out or switched accounts, so the game was closed. Its progress stays with the account it was played on.', '此浏览器已退出登录或切换了账号，游戏已关闭。进度保留在游玩时使用的账号中。')
            : ended === 'not_owned' ? t('This game was refunded, so it was closed. Buy it again to keep playing.', '这款游戏已退款，游戏已关闭。再次购买即可继续游玩。')
            : ended === 'unavailable' ? t('This game is no longer available, so it was closed.', '这款游戏已不再提供，游戏已关闭。')
            : t('The play session ended. Play again to start a new one.', '游玩会话已结束。重新开始即可开启新会话。')}
        </Notice>
      )}
      {/* Key Colour Game Hero Split (.pl-gh) */}
      <section className={`pl-gh${wide ? ' is-wide' : ''}`} style={ks}>
        <div className={`shot${url || busy === 'play' ? ' is-playing' : ''}`}>
          <Stage
            social={!!user} guest={!user && !!playingAs?.guest} onSignIn={() => navigate(loginUrl(`/g/${slug}?play=1`))} ctl={stage} poster={shown(g).cover || g.screenshot} posterMotion={shown(g).cover ? g.cover_video : null} blur={adult && !adultOk}
            seed={g.slug} url={url} starting={busy === 'play'} onTrialOver={endTrial} onSessionEnded={onSessionEnded}
            onQuit={quitGame} orientation={data.compat?.requirements?.orientation} controls={data.controls}
            badge={url && trialEnd !== null ? clock(left) : undefined} bar={false} splashMark={<BrandMark />} wide={wide}
            onClip={data.clips_open && user && !playingAs?.guest ? (c) => { stage.current?.exit(); setTake(c); } : undefined} onRecording={setRecording}
          >
            <div className="hc-col" style={{ justifyItems: 'center', textAlign: 'center', maxWidth: 380 }}>
              {adultGate ? (
                <MatureGate cats={mature} onConfirm={confirmAdult} onCancel={() => setAdultGate(false)} />
              ) : gate && cv ? (
                <CompatGate v={cv} onPlay={() => start()} onCancel={() => setGate(false)} />
              ) : !playable ? (
                soon ? <ComingSoonPanel slug={slug} note={soon.release_note} wished={wished} onChange={setWished} owner={!!data.is_owner} />
                  : <Badge tone="solid">{t('Offline', '已下线')}</Badge>
              ) : live && locked && canTry ? (
                <>
                  <PlayButton onClick={() => play()} disabled={busy === 'play'}>{busy === 'play' ? t('Starting…', '启动中…') : fresh || !user ? t('Try it free', '免费试玩') : t('Continue trial', '继续试玩')}</PlayButton>
                  <span style={{ color: '#fff', fontSize: 13.5, opacity: 0.9 }}>
                    {!user ? t('Sign in to start a {minutes}-minute free trial.', '登录即可开始 {minutes} 分钟免费试玩。', { minutes: trial!.minutes })
                      : t('{minutes} min free trial', '{minutes} 分钟免费试玩', { minutes: trial!.minutes })}
                  </span>
                </>
              ) : live && locked ? (
                <>
                  {trial?.over && <b style={{ color: '#fff' }}>{trialDone ? t('Your free trial has ended', '免费试玩已结束') : t('Free trial used', '免费试玩已用完')}</b>}
                  <PlayButton buy onClick={() => void buy()} disabled={busy === 'buy' || !canBuy}>{canBuy ? <>{t('Buy', '购买')} · {price(payCents)}</> : t('Not for sale right now', '暂不出售')}</PlayButton>
                </>
              ) : (
                <>
                  <PlayButton className="pl-play-dup" onClick={() => { wantCont.current = true; play(); }} disabled={busy === 'play'}>
                    {busy === 'play' ? t('Starting…', '启动中…') : cont ? t('Continue', '继续游戏') : t('Play now', '立即游玩')}
                  </PlayButton>
                  {cont && <span className="hc-tag">{resumeLine(cont)}</span>}
                </>
              )}
            </div>
          </Stage>
        </div>

        {/* Wide play: the card folded away; round buttons left in its place bring it back, go fullscreen or record a clip. */}
        {wide && (
          <div className="buy-rail">
            <Button iconOnly onClick={() => setWide(false)} aria-label={t('Show game details', '显示游戏详情')} title={t('Show game details', '显示游戏详情')} aria-expanded={false}>
              <PanelIcon open={false} />
            </Button>
            <Button iconOnly onClick={() => stage.current?.enter()} aria-label={t('Fullscreen', '全屏')} title={t('Fullscreen', '全屏')}>
              <Icon kind="expand" />
            </Button>
            {data.clips_open && user && !playingAs?.guest && (recording ? (
              <Button variant="danger" iconOnly onClick={() => stage.current?.clipStop()} aria-label={t('Stop recording', '停止录制')} title={t('Stop recording', '停止录制')}>
                <Icon kind="stop" />
              </Button>
            ) : (
              <Button iconOnly onClick={() => stage.current?.clipStart()} aria-label={t('Record a clip', '录制片段')} title={t('Record up to 30 seconds to share', '录制最长 30 秒的片段用于分享')}>
                <RecIcon />
              </Button>
            ))}
            <ClipRings slug={slug} />
          </div>
        )}

        {/* Right Key Colour Buy / Play Panel */}
        <div className="buy" hidden={wide}>
          <div className="hc-col" style={{ gap: 14 }}>
            <div className="hc-row wrap" style={{ gap: 6 }}>
              {g.tags.slice(0, 3).map((x: string) => (
                <Link key={x} to={`/c/${encodeURIComponent(x)}`} className="hc-badge" style={{ background: 'rgb(0 0 0 / .18)', color: 'inherit' }}>
                  {genreName(x)}
                </Link>
              ))}
              {meta?.rating && <AgeBadge age={meta.rating.age} />}
              {paid && data.owned && !data.is_owner && <span className="hc-badge" style={{ background: 'rgb(0 0 0 / .22)', color: 'inherit' }}>✓ {t('Owned', '已拥有')}</span>}
              {((data.jam_badges || g.jam_badges || []) as JamBadge[]).slice(0, 2).map((b) => (
                <Link key={b.award_id} to={`/jams/${encodeURIComponent(b.jam_slug)}`} className="hc-badge" style={{ background: 'rgb(0 0 0 / .24)', color: 'inherit', textDecoration: 'none' }} title={b.jam_title}>
                  <Icon kind={b.official ? 'trophy' : 'spark'} size={13} />
                  <span>{b.rank != null ? `#${b.rank} ` : ''}{localizedLabel(b.label || b.badge_key, b.label_i18n)}</span>
                </Link>
              ))}
            </div>
            <h1 className="hc-display" data-long-title={title.length + (title.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length || 0) > 44 || undefined} style={wordFit(title)}>{title}</h1>
            <p>{tagline ? `${tagline} · ${g.author}` : g.author}</p>
          </div>

          <div className="price">
            {soon ? <span>{soon.release_note || t('Coming soon', '即将推出')}</span> : (
              <>
                <span>{price(payCents)}</span>
                {sale && <><s>{price(sale.regular_cents)}</s><em>-{sale.percent_off}% · {saleEnds(sale.ends_at)}</em></>}
                {!sale && payCents < g.price_cents && <s>{price(g.price_cents)}</s>}
              </>
            )}
          </div>

          <div className="hc-col" style={{ gap: 10 }}>
            {playable ? (
              <>
                {live && url && trialEnd !== null && trial && (
                  <div className="surface-sub buy-trial" role="status">
                    <div className="hc-row">
                      <b className="grow">{t('Free trial', '免费试玩')}</b>
                      <span className="hc-num">{t('{time} left', '剩余 {time}', { time: clock(left) })}</span>
                    </div>
                    <div className="hc-meter"><i style={{ '--w': `${Math.min(100, (left / (trial.minutes * 60)) * 100)}%` } as CSSProperties} /></div>
                  </div>
                )}
                <div className="buy-play">
                  {live && locked ? (
                    canGift && canBuy ? (
                      <BuyMenu label={<>{t('Buy game', '购买并开始游玩')} · {price(payCents)}</>} price={price(payCents)} disabled={busy === 'buy'} onBuy={() => void buy()} onAsk={() => setGiftMode({ mode: 'ask' })} />
                    ) : (
                      <Button variant="onkey" size="lg" block onClick={() => void buy()} disabled={busy === 'buy' || !canBuy}>
                        {canBuy ? <>{t('Buy game', '购买并开始游玩')} · {price(payCents)}</> : t('Not for sale right now', '暂不出售')}
                      </Button>
                    )
                  ) : (
                    <Button variant="onkey" size="lg" block onClick={() => toStage()} disabled={busy === 'play' || !!url} icon={<Icon kind="play" />}>
                      {busy === 'play' ? t('Starting…', '启动中…') : url ? t('Playing', '游玩中') : cont ? t('Continue playing', '继续游玩') : t('Play now', '立即游玩')}
                    </Button>
                  )}
                  {/* Wide play: fold the card away so the game takes the page's width. */}
                  {url && roomy && (
                    <Button className="buy-fold" variant="tint" size="lg" iconOnly onClick={() => setWide(true)} aria-label={t('Hide details and widen the game', '收起详情，加宽游戏')} title={t('Hide details and widen the game', '收起详情，加宽游戏')} aria-expanded>
                      <PanelIcon open />
                    </Button>
                  )}
                </div>

                {!live && (
                  <div className="surface-sub" role="status" style={{ padding: '12px 14px', background: 'rgb(0 0 0 / .16)', color: 'inherit', fontSize: 'var(--fs-sm)' }}>
                    {t('This game is no longer sold, but you own it and can keep playing.', '此游戏已停售，但你已购买仍可继续游玩。')}
                  </div>
                )}

                {live && locked && canTry && !url && (
                  <Button variant="tint" block onClick={() => toStage()} disabled={busy === 'play'} icon={<Icon kind="play" />}>
                    {tryLabel}
                  </Button>
                )}
                {live && locked && canTry && !url && needsEmail && (
                  <p className="buy-note">{t('Free trials need a confirmed email. We will email you a code when you start.', '免费试玩需要先确认邮箱，开始时我们会给你发送验证码。')}</p>
                )}

                {live && (() => {
                  // Secondary actions: text buttons share the row and wrap when a locale runs long. The gift button
                  // always rides with the last text button, so it never ends up alone on a row of its own.
                  const more = [
                    user && !paid && (
                      <Button key="lib" variant="tint" onClick={toggleLibrary} disabled={busy === 'lib'} icon={<Icon kind={inLibrary ? 'check' : 'plus'} />}>
                        {inLibrary ? t('In library', '已在游戏库') : t('Add to library', '加入游戏库')}
                      </Button>
                    ),
                    user && paid && locked && !data.is_owner && (data.can_wish || wished) && <WishButton key="wish" slug={slug} wished={wished} onChange={setWished} />,
                    data.can_collect !== false && <AddToList key="list" slug={g.slug} block={false} />,
                  ].filter(Boolean) as ReactNode[];
                  const gift = canGift && (
                    <Button key="gift" variant="tint" iconOnly onClick={() => setGiftMode({ mode: 'give' })} aria-label={t('Gift to a friend', '赠送给好友')} title={t('Gift to a friend', '赠送给好友')}>
                      <Icon kind="gift" />
                    </Button>
                  );
                  if (!more.length && !gift) return null;
                  const last = more.pop();
                  return (
                    <div className="buy-more">
                      {more}
                      <div className="buy-pair">{last}{gift}</div>
                    </div>
                  );
                })()}
                {!locked && cont && !url && (
                  <button type="button" onClick={() => toStage(false)} style={{ fontSize: 13.5, textDecoration: 'underline', justifySelf: 'start' }}>
                    {t('Start from the title screen', '从标题画面开始')}
                  </button>
                )}
              </>
            ) : soon && !data.is_owner ? (
              <WishButton slug={slug} wished={wished} onChange={setWished} block size="lg" />
            ) : null}
          </div>

          <div className="facts">
            <div>
              <b>{posPct !== null ? `${posPct}%` : g.rating != null ? `★ ${g.rating.toFixed(1)}` : '—'}</b>
              <span>{g.rating_count ? t('Positive · {n} reviews', '好评 · {n} 篇', { n: num(g.rating_count) }) : t('No reviews yet', '暂无评价')}</span>
            </div>
            <div>
              <b>{num(g.plays)}</b>
              <span>{g.playing > 0 ? t('{n} playing now', '{n} 人正在玩', { n: num(g.playing) }) : t('plays', '次游玩')}</span>
            </div>
          </div>
        </div>
      </section>

      {/* Sticky section pills (.pl-gtabs) */}
      <GameTabs liveStatus={live} slug={slug} onJump={revealAll} />

      {data.is_owner && (
        <Notice actions={<Button size="sm" to={`/console/p/${g.id}`}>{t('Open in console', '在控制台打开')}</Button>}>
          {t('This is your game. Players see this page.', '这是你的游戏，玩家看到的就是这个页面。')}
        </Notice>
      )}

      {/* Main 2-column split (.pl-cols) */}
      <div className="pl-cols">
        <div id={description || controls ? undefined : 'about'} className="hc-col" style={{ gap: 'var(--section-gap)' }}>
          {(description || controls) && (
            <section className="pl-prose" id="about">
              <h2 className="hc-display">{t('About this game', '关于这款游戏')}</h2>
              {description && <div className="prose">{description}</div>}
              {controls && (
                <>
                  <h3>{t('Controls', '操作方式')}</h3>
                  <div className="prose">{controls}</div>
                </>
              )}
            </section>
          )}

          {narrow && creatorCard('pl-creator-main')}
          {meta && <Glance meta={meta} tags={g.tags} />}
          {data.compat && <CompatSection c={data.compat} v={cv} foldable />}
          {meta && <LanguagesSection l={meta.languages} declared={meta.languages_declared} listings={listings} foldable />}
          {(live || soon) && <NearView eager={eagerAll}><DevlogSection slug={slug} /></NearView>}

          {/* Reviews section with fixed thumbs-up / rating alignment */}
          <section className="pl-sec" id="reviews" style={{ gap: 20 }}>
            <div className="pl-head">
              <h2 className="hc-display" style={{ fontSize: 'var(--fs-3xl)' }}>{t('Reviews', '评价')}</h2>
              <span className="hc-spacer" />
              {g.rating_count > 0 && <Verdict g={g} full />}
            </div>

            {totalRatings > 0 && (
              <div className="pl-score" style={ks}>
                <div className="big">{posPct !== null ? <>{posPct}<small className="pct">%</small></> : g.rating?.toFixed(1)}</div>
                <div className="bars">
                  {[5, 4, 3, 2, 1].map((n) => {
                    const pct = totalRatings ? Math.round((data.rating_dist[n - 1] / totalRatings) * 100) : 0;
                    return (
                      <div key={n}>
                        <span>{n}★</span>
                        <span className="hc-meter"><i style={{ '--w': `${pct}%` } as CSSProperties} /></span>
                        <span className="hc-num">{pct}%</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {canReview ? (
              <div className="hc-surface hc-pad hc-col" style={{ gap: 16 }}>
                <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
                  <h3 className="hc-h3">{data.my_review ? t('Your review', '修改你的评价') : t('Write a review', '写评价')}</h3>
                  {/* FIXED segmented recommend toggle: horizontal inline-flex with crisp 18px thumbs icon */}
                  <div className="hc-seg" role="group" aria-label={t('Recommend?', '是否推荐')}>
                    <button type="button" aria-pressed={rating >= 4} onClick={() => setRating((r) => (r >= 4 ? r : 5))}>
                      <Icon kind="thumb" /><span>{t('Recommend', '推荐')}</span>
                    </button>
                    <button type="button" aria-pressed={rating > 0 && rating <= 3} onClick={() => setRating((r) => (r > 0 && r <= 3 ? r : 2))}>
                      <Icon kind="thumbDown" /><span>{t('Not recommended', '不推荐')}</span>
                    </button>
                  </div>
                </div>
                <div className="hc-row wrap" style={{ gap: 12 }}>
                  <span className="hc-small">{t('Score', '星级评分')}</span>
                  <div className="pl-star-pick" role="radiogroup" aria-label={t('Rating', '评分')}>
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        role="radio"
                        aria-checked={rating === n}
                        aria-label={`${n} / 5`}
                        className={n <= rating ? 'on' : ''}
                        onClick={() => setRating(n)}
                      >
                        <Icon kind="star" />
                      </button>
                    ))}
                  </div>
                  <span className="hc-small hc-num"><b>{rating} / 5</b></span>
                </div>
                <Textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  maxLength={2000}
                  placeholder={t('What did you like? What would make it better? (optional)', '说说你的感受，喜欢哪些地方？哪里还可以更好？（选填）')}
                />
                <div className="hc-row">
                  <Button variant="ink" disabled={!rating || busy === 'review'} loading={busy === 'review'} onClick={review}>
                    {data.my_review ? t('Update review', '更新评价') : t('Post review', '发布评价')}
                  </Button>
                </div>
              </div>
            ) : !data.is_owner && (
              !user ? (
                <p className="hc-mute"><Link to={loginUrl()} className="hc-link">{t('Sign in', '登录')}</Link> {t('and play to leave a review.', '并游玩后即可评价。')}</p>
              ) : paid && data.purchased === false ? (
                <p className="hc-mute">{t('Buy this game before reviewing it.', '购买这款游戏后即可评价。')}</p>
              ) : !data.played && (paid || config.settings.review_requires_play) ? (
                <p className="hc-mute">{t('Play for at least {n} seconds to leave a review.', '游玩至少 {n} 秒后即可评价。', { n: config.settings.play_min_seconds })}</p>
              ) : null
            )}

            <ReviewsList slug={slug} initial={data.reviews} total={data.reviews_total ?? data.reviews.length} owner={!!data.is_owner || user?.role === 'admin'} onChange={reload} />
          </section>

          <div id="community" className="hc-col" style={{ gap: 40 }}>
            {live && (
              <NearView eager={eagerAll}>
                <LevelsSection slug={slug} owner={!!data.is_owner || user?.role === 'admin'} settings={settingsTo} onPlay={(id) => { levelRef.current = id; joinRef.current = null; watchRef.current = null; if (url) { setUrl(null); setTimeout(() => startRef.current(), 50); } else startRef.current(); window.scrollTo({ top: 0, behavior: 'smooth' }); }} />
              </NearView>
            )}
            {live && (
              <NearView eager={eagerAll}>
                <ClipsSection slug={slug} owner={!!data.is_owner} off={!!data.clips_off} settings={settingsTo} poster={shown(g).cover || g.screenshot || null} />
              </NearView>
            )}
            {live && (
              <NearView eager={eagerAll}>
                <CommunityBoard slug={slug} settings={settingsTo} />
              </NearView>
            )}
          </div>

          {take && <ClipSaveDialog slug={slug} game={title} take={take} onClose={() => setTake(null)} />}
          {user && live && !data.is_owner && <ReportGame slug={slug} />}
          {!user && live && <p className="hc-small"><Link to={loginUrl(`/g/${slug}`)} className="hc-link">{t('Sign in to report this game', '登录后举报这款游戏')}</Link></p>}
        </div>

        {/* Sticky right sidebar */}
        <aside>
          {/* Creator card (on one column it sits under the description instead) */}
          {!narrow && creatorCard('pl-creator-side')}

          {/* Purchase extras: coupon, bundle offer, gift requests and refund */}
          {(() => {
            const giftObj = data.gift as GameGift | null | undefined;
            const showGiftRequests = !!(live && canGift && giftObj && ((giftObj.asked_by?.length ?? 0) > 0 || (locked && (giftObj.asked?.length ?? 0) > 0)));
            const refundSt = data.refund as RefundState | null | undefined;
            const showRefundBox = !!(refundSt && !data.is_owner && !refundSt.reasons?.includes('not_charged') && !refundSt.reasons?.includes('not_paid'));
            const showBundleOffer = !!(live && locked && offer);
            const showCouponField = !!(live && locked && !data.is_owner && config.payments);
            const showBundleLines = !!(live && locked && ((data.bundles as BundleLine[] | undefined)?.length ?? 0) > 0);
            const showSellerLegal = !!(live && locked && config.payments);
            if (!showBundleOffer && !showCouponField && !showBundleLines && !showGiftRequests && !showRefundBox && !showSellerLegal) return null;
            return (
              <div className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
                {showBundleOffer && (
                  <p className="hc-small"><Badge tone="good">{t('Bundle price', '合集价')}</Badge> {t('You own another game of {title}: {pct}% off.', '你已拥有「{title}」中的其他游戏：{pct}% 折扣。', { title: offer.title, pct: offer.percent_off })}</p>
                )}
                {showCouponField && <CouponField slug={slug} applied={coupon} onApply={setCoupon} />}
                {showBundleLines && <BundleLines lines={(data.bundles || []) as BundleLine[]} />}
                {showGiftRequests && <GiftRequests gift={giftObj!} locked={locked} onGive={(to) => setGiftMode({ mode: 'give', to })} />}
                {showRefundBox && <RefundBox st={refundSt!} title={title} onDone={reload} compact />}
                {showSellerLegal && (
                  <p className="hc-faint fs-xs">
                    {t('Sold by {seller}.', '由 {seller} 销售。', { seller: OPERATOR.name })} <Link to="/legal/purchases" className="hc-link">{legalTitle('purchases')}</Link> · <Link to="/legal/refunds" className="hc-link">{legalTitle('refunds')}</Link>
                  </p>
                )}
              </div>
            );
          })()}

          {/* Game facts (.pl-facts) */}
          <div className="hc-surface hc-pad">
            <dl className="pl-facts">
              <div><dt>{t('Plays', '游玩次数')}</dt><b className="hc-num">{num(g.plays)}</b></div>
              <div><dt>{t('Time played', '累计时长')}</dt><b className="hc-num">{playTime(g.minutes * 60)}</b></div>
              {meta?.players && <div><dt>{t('Players', '游玩人数')}</dt><b>{playersText(meta.players)}</b></div>}
              {meta?.rating && <div><dt>{t('Age rating', '年龄分级')}</dt><b>{ageLabel(meta.rating.age)}</b></div>}
              <div><dt>{t('Rarity', '稀有度')}</dt><b title={rarityHint()}>{R.name()}</b></div>
              <div><dt>{t('Version', '版本')}</dt><b className="hc-code">v{g.version ?? '—'}</b></div>
              {!soon && <div><dt>{t('Released', '发行日期')}</dt><b>{date(g.published_at)}</b></div>}
              <div><dt>{t('Updated', '更新于')}</dt><b>{date(g.updated_at)}</b></div>
              {data.compat && <div><dt>{t('Compatibility', '兼容性')}</dt><b><a href="#compatibility"><CompatPill v={cv} /></a></b></div>}
              {meta && <div><dt>{t('Languages', '语言')}</dt><b><a href="#languages"><LangPill l={meta.languages} /></a></b></div>}
            </dl>
          </div>

          {((data.jam_badges || g.jam_badges || []) as JamBadge[]).length > 0 && (
            <div className="hc-surface hc-pad hc-col" style={{ gap: 10 }}>
              <b>{t('Event awards', '活动奖项')}</b>
              <JamBadgesList badges={(data.jam_badges || g.jam_badges) as JamBadge[]} />
            </div>
          )}

          {user && (playable || data.refund) && <NearView eager={eagerAll}><MyProgress slug={slug} playing={!!url} /></NearView>}
          {(playable || data.refund) && <NearView eager={eagerAll}><Achievements slug={slug} playing={!!url} /></NearView>}
          {live && <ShareCard slug={slug} title={title} />}

          {!soon && (
            <Notice tone="good" title={t('Verified playable', '已验证可玩')}>
              {t('Every game here was run in a real browser and checked for playability before it went live.', '每款游戏在上线前都在真实浏览器中运行并通过了可玩性验证。')}
            </Notice>
          )}
          {g.open_implementation && (
            <div className="hc-surface hc-pad hc-col" style={{ gap: 8 }}>
              <b>{t('Open implementation', '开放实现')}</b>
              <p className="hc-small">{t('Its creator shares how it is built as a build skill, never its code.', '作者以构建技能的形式分享它的制作方式，但不包括源码。')}</p>
              <Link to={`/creator-store/${g.slug}`} className="hc-link">{g.skill_price_cents > 0 ? t('Get the build skill', '获取构建技能') : t('Copy the build skill', '复制构建技能')} →</Link>
            </div>
          )}
        </aside>
      </div>

      {verifyEmail && <VerifyEmailDialog onClose={() => setVerifyEmail(false)} onVerified={() => { setVerifyEmail(false); void reload(); start(); }} />}
      {consent.dialog}
      {giftMode && <GiftDialog mode={giftMode.mode} preselect={giftMode.to} slug={g.slug} title={title} cents={g.price_cents} gift={data.gift} adult={adult} onClose={() => setGiftMode(null)} onDone={reload} />}

      <div id="more" className="hc-col" style={{ gap: 'var(--section-gap)' }}>
        <NearView eager={eagerAll}>
          <MoreFrom owner={g.owner_id} author={g.author} slug={g.slug} />
          <MoreLike tag={genre} slug={g.slug} />
        </NearView>
      </div>
      <div data-game-end aria-hidden="true" style={{ height: 1 }} />
    </div>
  );
}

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
  return (
    <div className="hc-dd" ref={box} style={{ width: '100%' }}>
      <button ref={btn} type="button" className="hc-btn hc-btn--lg hc-btn--onkey hc-btn--block" disabled={disabled} aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen(!open)} onKeyDown={(e) => { if (e.key === 'ArrowDown' && !open) { e.preventDefault(); setOpen(true); } }}>
        <span>{label}</span><Icon kind="chev" />
      </button>
      {open && (
        <div ref={menu} className="hc-menu" role="menu" aria-label={t('Buy game', '购买游戏')} onKeyDown={keys} style={{ width: '100%', color: 'var(--text)' }}>
          <button type="button" role="menuitem" onClick={pick(onBuy)}>
            <div><b style={{ display: 'block' }}>{t('Buy for myself', '为自己购买')}</b><small className="hc-mute">{t('{price}, goes straight to your library', '{price}，直接加入你的游戏库', { price: amount })}</small></div>
          </button>
          <button type="button" role="menuitem" onClick={pick(onAsk)}>
            <div><b style={{ display: 'block' }}>{t('Ask a friend to gift it', '请好友赠送')}</b><small className="hc-mute">{t('Send a request to a friend', '向好友发送请求')}</small></div>
          </button>
        </div>
      )}
    </div>
  );
}

function GiftRequests({ gift, locked, onGive }: { gift: GameGift; locked: boolean; onGive: (to: string) => void }) {
  const names = (l: GameGift['asked']) => l.map((a) => a.friend.name).join(', ');
  if (!gift.asked_by.length && !(locked && gift.asked.length)) return null;
  return (
    <div className="hc-col" style={{ gap: 8 }}>
      {gift.asked_by.length > 0 && (
        <div className="hc-row" style={{ gap: 10 }}>
          <Icon kind="gift" />
          <span className="grow hc-small">{gift.asked_by.length === 1 ? t('{name} asked you for this game', '{name} 请你赠送这款游戏', { name: gift.asked_by[0].friend.name }) : t('{names} asked you for this game', '{names} 请你赠送这款游戏', { names: names(gift.asked_by) })}</span>
          <Button size="sm" onClick={() => onGive(gift.asked_by[0].friend.id)}>{t('Gift it', '赠送')}</Button>
        </div>
      )}
      {locked && gift.asked.length > 0 && (
        <p className="hc-small">{t('You asked {names}.', '你已向 {names} 发出请求。', { names: names(gift.asked) })} <Link to="/gifts" className="hc-link">{t('Gifts', '礼物')}</Link></p>
      )}
    </div>
  );
}

function ReportGame({ slug }: { slug: string }) {
  const { act, busy } = useAct();
  const [open, setOpen] = useState(false), [reason, setReason] = useState(''), [detail, setDetail] = useState(''), [sent, setSent] = useState(false);
  if (sent) return <p className="hc-mute hc-small">{t('Thanks. The platform team will look at your report.', '感谢，平台团队会查看你的举报。')}</p>;
  if (!open) return <p className="hc-small"><button type="button" className="hc-link" onClick={() => setOpen(true)}>{t('Report this game', '举报这款游戏')}</button></p>;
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
      <div className="hc-row"><Button variant="ink" disabled={!reason || busy === 'report'} onClick={send}>{t('Send report', '提交举报')}</Button><Button variant="ghost" onClick={() => setOpen(false)}>{t('Cancel', '取消')}</Button></div>
    </Card>
  );
}

const REVIEWS_PER = 10;
function ReviewsList({ slug, initial, total, owner, onChange }: { slug: string; initial: any[]; total: number; owner: boolean; onChange: () => void }) {
  const [page, setPage] = useState(1), [rows, setRows] = useState<any[]>(initial), [countTotal, setCountTotal] = useState(total), [loading, setLoading] = useState(false);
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

  if (!countTotal && !rows.length) {
    return <EmptyState compact icon="chat" title={t('No reviews yet', '还没有评价')}>{t('Be the first to say something.', '来做第一个吧。')}</EmptyState>;
  }
  const go = (p: number) => { setPage(p); box.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

  return (
    <div ref={box} className="hc-col" style={{ gap: 14 }}>
      {loading ? <Skeleton className="hc-col" style={{ gap: 14 }}>{rows.map((_: any, i: number) => (
        <article className="pl-review" key={i}>
          <header>
            <Sk kind="dot" className="hc-avatar" />
            <span className="rv-who"><b><SkT w={110} /></b><small><SkT w={70} /></small></span>
          </header>
          <SkLines lines={2} />
        </article>
      ))}</Skeleton> : rows.map((r: any, i: number) => {
        const up = r.rating >= 4;
        const down = r.rating <= 2;
        return (
          <article className="pl-review" key={`${page}-${i}`}>
            <header>
              <span className="hc-avatar" style={keyStyle(r.name || String(i))}>{String(r.name || '?').slice(0, 1).toUpperCase()}</span>
              <span className="rv-who">
                {r.profile ? <Link to={`/u/${encodeURIComponent(r.profile)}`}><b>{r.name}</b></Link> : <b>{r.name}</b>}
                <small>
                  {ago(r.at)}
                  {r.mine && <> · {t('You', '你')}</>}
                </small>
              </span>
              <span className={'pl-review-badge ' + (up ? 'is-good' : down ? 'is-bad' : '')}>
                <Icon kind={down ? 'thumbDown' : 'thumb'} />
                <span>{r.rating}/5 · {up ? t('Recommended', '推荐') : down ? t('Not recommended', '不推荐') : t('Mixed', '一般')}</span>
              </span>
            </header>
            {r.body && <TranslatableText slug={slug} rref={r.ref} part="review" text={r.body} lang={r.lang} />}
            <ReviewReply slug={slug} rid={r.rid} rref={r.ref} reply={r.reply} owner={owner} onDone={onChange} />
          </article>
        );
      })}
      <ListPager page={page} total={countTotal} perPage={REVIEWS_PER} onPage={go} />
    </div>
  );
}

export const GameSkeleton = ({ tv = query().get('tv') === '1' }: { tv?: boolean } = {}) => (
  <Skeleton className="pl-main tight">
    {tv && <div><SkBtn size="sm" w={168} /></div>}
    <section className="pl-gh">
      <div className="shot" style={{ background: 'var(--fill)' }}><Sk kind="art" w="100%" h="100%" /></div>
      <div className="buy" style={{ background: 'var(--surface)', color: 'var(--text)' }}>
        <div className="hc-col" style={{ gap: 14 }}>
          <div className="hc-row wrap" style={{ gap: 6 }}><Sk kind="tag" w={72} h={28} /><Sk kind="tag" w={56} h={28} /></div>
          <h1 className="hc-display"><SkT w="74%" /></h1>
          <p><SkLines lines={2} /></p>
        </div>
        <div className="price"><SkT w={98} /></div>
        <div className="hc-col" style={{ gap: 10 }}><SkBtn size="lg" w="100%" /><SkBtn w="100%" /></div>
        <div className="facts">
          {[0, 1].map((i) => <div key={i}><b><SkT w={44} /></b><span><SkT w={80} /></span></div>)}
        </div>
      </div>
    </section>
    <nav className="pl-gtabs" aria-hidden="true">
      {[t('About', '介绍'), t('Reviews', '评价'), t('Community', '社区'), t('More', '更多')].map((l, i) => <a key={i} aria-current={i ? undefined : 'true'}>{l}</a>)}
    </nav>
    <div className="pl-cols">
      <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
        <section className="pl-prose">
          <h2 className="hc-display">{t('About this game', '关于这款游戏')}</h2>
          <p><SkLines lines={4} /></p>
        </section>
        <section className="pl-sec" style={{ gap: 20 }}>
          <div className="pl-head"><h2 className="hc-display" style={{ fontSize: 'var(--fs-3xl)' }}>{t('Reviews', '评价')}</h2></div>
          <div className="hc-surface hc-pad"><SkLines lines={2} /></div>
        </section>
      </div>
      <aside className="hc-col" style={{ gap: 16 }}>
        <div className="hc-surface hc-pad hc-row" style={{ gap: 14 }}>
          <Sk kind="dot" w={48} h={48} />
          <div><b><SkT w={108} /></b><small style={{ display: 'block' }}><SkT w={68} /></small></div>
        </div>
        <div className="hc-surface hc-pad">
          <dl className="pl-facts">{[0, 1, 2, 3].map((i) => <div key={i}><dt><SkT w={80} /></dt><dd><SkT w={68} /></dd></div>)}</dl>
        </div>
      </aside>
    </div>
    <SkShelf />
  </Skeleton>
);

// Creator Store (/creator-store, /creator-store/:slug): quiet software .ap-skill cards and skill detail page.
import { useEffect, useRef, useState } from 'react';
import { api, date, shown, type ListingI18n, Fail, Link, loginUrl, navigate, num, query, setPageCrumb, t, usd, useAct, useApp, useData, useLang } from '../lib';
import { LANGS } from '../i18n/langs';
import { Badge, Button, EmptyState, Icon, KeyValue, ListPager, Notice, Segmented, Select, Stat, Steps, Ticks, keyStyle, useTextHeight } from '../ui';
import { Skeleton, Sk, SkBtn, SkLines, SkT, SkText } from '../ui/skeleton';
import { headingId, SkillMarkdown } from '../skill-md';
import { useBuyConsent } from '../buy-consent';
import { legalTitle } from '../legal-title';

const PER = 24;
// How many cards the last list showed: the loading skeleton draws as many, so nothing jumps when the list arrives.
let lastCount = 4;

interface SkillLangMeta { description: string; sections: string[]; characters: number }
export interface SkillEntry {
  game: { id: string; slug: string; title: string; tagline: string; by: string; tags: string[]; cover: string | null; lang?: string; i18n?: ListingI18n; game_page: string; plays: number; live_version: number; price_cents: number };
  skill: { name: string; price_cents: number; free: boolean; version: number; in_sync: boolean; written_by_platform: boolean; lang?: string; languages?: string[]; i18n?: Record<string, SkillLangMeta>; description: string; sections: string[]; characters: number; sales: number; copies: number; updated_at: number; page: string; owned?: boolean };
}
interface SkillItem extends SkillEntry {
  shared: boolean; access: 'free' | 'yours' | 'admin' | 'bought' | null; locked: boolean; active_lang?: string; content: string | null; skill_md: string | null;
  buy: { price_cents: number; sign_in: boolean } | null; never_shared: string;
  yours?: { sales: number; copies: number; views: number; creator_receives_per_sale: number | null };
}

const langLabel = (code: string) => LANGS.find((l) => l.code === code)?.name || code;
const priceTag = (s: SkillEntry['skill']) => (s.free ? <Badge tone="good" dot={false}>{t('Free', '免费')}</Badge> : <Badge tone="accent" dot={false}>{usd(s.price_cents)}</Badge>);
const skillCopies = (copies: number) => {
  const n = num(copies);
  return copies === 1 ? t('{n} copy', '{n} 次复制', { n }) : t('{n} copies', '{n} 次复制', { n });
};

const SkillCardSkeleton = () => {
  const text = useTextHeight<HTMLSpanElement>();
  return (
    <div className="ap-skill">
      <header className="match-h">
        <span className="hc-thumb sk" />
        <span style={{ minWidth: 0 }} ref={text}>
          <b className="clip"><SkT w={130} /></b>
          <small className="clip"><SkT w={100} /></small>
        </span>
      </header>
      <p><SkLines lines={2} /></p>
      <footer><Sk kind="tag" className="sk-badge" w={44} /><Sk kind="tag" className="sk-badge" w={68} /><span className="p"><SkT w={42} /></span></footer>
    </div>
  );
};

export function CreatorStore({ pending }: { pending?: boolean }) {
  const [q, setQ] = useState(query().get('q') || ''), [price, setPrice] = useState<'all' | 'free' | 'paid'>('all'), [sort, setSort] = useState('popular');
  const [page, setPage] = useState(() => Math.max(1, Number(query().get('page')) || 1));
  const [typed, setTyped] = useState(q);
  useEffect(() => { const h = setTimeout(() => setQ(typed.trim()), 250); return () => clearTimeout(h); }, [typed]);
  useEffect(() => { setPage(1); }, [q, price, sort]);
  const path = `/creator-store?${new URLSearchParams({ ...(q ? { q } : {}), ...(price !== 'all' ? { price } : {}), sort, page: String(page), per_page: String(PER) }).toString()}`;
  const { data, error, loading, stale, reload } = useData<{ total: number; page: number; per_page: number; pages: number; skills: SkillEntry[] }>(pending ? null : path);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  useEffect(() => { if (data) lastCount = Math.max(1, Math.min(PER, data.skills.length)); }, [data]);
  const user = useApp()?.user;

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Creator Store', '创作者商店')}</h1>
          <p>{t('Build skills from live games. Give your agent techniques that other creators have already put to work.', '来自线上游戏的构建技能。让你的智能体直接用上别人验证过的做法。')}</p>
        </div>
        <div className="acts">
          {pending ? <SkBtn w={150} /> : user?.makes_games ? <Button variant="primary" to="/console">{t('Share your game\'s skill', '分享你的游戏技能')}</Button> : <Button variant="primary" to="/create"><Icon kind="wand" />{t('Make a game', '创作游戏')}</Button>}
        </div>
      </div>

      <section className="ap-panel ap-skill-how">
        <header><h3>{t('How build skills work', '构建技能如何运作')}</h3></header>
        <Steps items={[
          t('A creator opens up their game\'s implementation and chooses free or a price.', '创作者开放游戏的实现方式，并选择免费或定价。'),
          t('Before every release, the game\'s development agent updates the skill, so it always matches the live version.', '每次发布前，游戏的开发智能体都会更新技能，确保它始终对应线上版本。'),
          t('You copy the skill into your own agent. It captures the game\'s best practices; how close you get depends on your agent.', '你把技能复制到自己的智能体中。它记录了这款游戏的最佳实践；能做到多接近取决于你的智能体。'),
        ]} />
      </section>

      <div className="hc-row wrap">
        <div className="hc-search" style={{ flex: '1 1 320px' }}>
          <Icon kind="search" />
          <input className="hc-input" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t('Search skills by game, genre or technique', '按游戏、类型或技术搜索技能')} aria-label={t('Search skills', '搜索技能')} />
        </div>
        <Segmented label={t('Price', '价格')} value={price} onChange={setPrice} options={[['all', t('All', '全部')], ['free', t('Free', '免费')], ['paid', t('Paid', '付费')]]} />
        <Select style={{ width: 'auto' }} value={sort} onChange={(e) => setSort(e.target.value)} aria-label={t('Sort', '排序')}>
          <option value="popular">{t('Most played games', '游玩最多的游戏')}</option>
          <option value="new">{t('Recently updated', '最近更新')}</option>
          <option value="sales">{t('Most used', '使用最多')}</option>
        </Select>
      </div>

      {error && (!data || stale) ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? (
          <Skeleton className="ap-cards ap-skill-cards">{Array.from({ length: lastCount }, (_, i) => <SkillCardSkeleton key={i} />)}</Skeleton>
        ) : !data!.skills.length ? (
          <div className="ap-panel">
            <EmptyState compact title={q || price !== 'all' ? t('No skill matches that.', '没有符合条件的技能。') : t('No skills shared yet', '还没有分享的技能')}>
              {t('Creators share a skill by turning on Build skill (Open Implementation) for a live game.', '创作者在项目页为线上游戏开启「构建技能」（开放实现）后，即可分享技能。')}
            </EmptyState>
          </div>
        ) : (
          <>
            <div className="ap-cards ap-skill-cards">{data!.skills.map((e) => <SkillCard key={e.game.id} e={e} />)}</div>
            <ListPager flush page={page} total={data!.total} perPage={PER} onPage={(p) => { setPage(p); scrollTo({ top: 0 }); }} />
          </>
        )}

    </div>
  );
}

export function SkillCard({ e: raw }: { e: SkillEntry }) {
  const lang = useLang();
  const e = { ...raw, game: shown(raw.game) };
  const tr = lang !== 'en' ? e.skill.i18n?.[lang] : undefined;
  const desc = tr?.description || e.skill.description || e.game.tagline;
  const ks = keyStyle(e.game.slug);
  const text = useTextHeight<HTMLSpanElement>();

  return (
    <Link to={`/creator-store/${e.game.slug}`} className="ap-skill">
      <header className="match-h">
        <span className="hc-thumb" style={ks}>
          {e.game.cover ? <img src={e.game.cover} alt="" loading="lazy" /> : <b style={{ display: 'grid', placeItems: 'center', width: '100%', height: '100%', color: 'var(--on-key)' }}>{e.game.title.slice(0, 1)}</b>}
        </span>
        <span style={{ minWidth: 0 }} ref={text}>
          <b className="clip">{e.game.title}</b>
          <small className="clip">{t('by {name}', '作者 {name}', { name: e.game.by })}</small>
        </span>
      </header>
      <p>{desc}</p>
      <footer>
        <Badge dot={false}>{e.skill.in_sync ? `v${e.game.live_version}` : `v${e.skill.version}`}</Badge>
        {e.skill.copies > 0 ? <Badge dot={false}>{skillCopies(e.skill.copies)}</Badge> : <Badge tone="accent" dot={false}>{t('New', '新上架')}</Badge>}
        {e.skill.owned && <Badge tone="good" dot={false}>{t('Yours', '已拥有')}</Badge>}
        <span className="p">{e.skill.free ? t('Free', '免费') : usd(e.skill.price_cents)}</span>
      </footer>
    </Link>
  );
}

export const SkillPageSkeleton = () => {
  const headText = useTextHeight<HTMLSpanElement>();
  const [hBefore, hAfter] = t('Build a game like {title}', '做一款像 {title} 一样的游戏', { title: '\0' }).split('\0');
  return (
    <Skeleton className="ap-flow ap-skill-detail">
      <div className="ap-head">
        <span className="id match-h">
          <span className="hc-thumb sk" />
          <span ref={headText}>
            <span className="hc-row wrap" style={{ gap: 10 }}><h1>{hBefore}<SkT w={240} />{hAfter}</h1><Sk kind="tag" className="sk-badge" w={52} /></span>
            <p><SkT w={240} /></p>
            <p className="ap-skill-by"><SkT w={96} /></p>
          </span>
        </span>
        <div className="acts ap-skill-acts-head"><SkBtn w={146} /><SkBtn w={116} /></div>
      </div>
      <div className="ap-split side">
        <div className="hc-col" style={{ gap: 16 }}>
          <section className="ap-panel ap-doc">
            <div className="skill-md">
              <h2><SkT w="44%" /></h2>
              <SkText lines={4} />
              <h2><SkT w="38%" /></h2>
              <SkText lines={5} />
              <h2><SkT w="48%" /></h2>
              <SkText lines={3} />
            </div>
          </section>
        </div>
        <aside className="hc-col" style={{ gap: 16 }}>
          <section className="ap-panel ap-skill-use">
            <header><h3>{t('Use it with your agent', '配合你的智能体使用')}</h3></header>
            <div className="ap-skill-acts-side"><SkBtn w="100%" /><SkBtn w="100%" /></div>
            <Steps items={[
              t('Copy the skill or download SKILL.md.', '复制技能或下载 SKILL.md。'),
              <SkLines key="s2" lines={2} w="92%" last="68%" />,
              t('Ask your agent to build your own game with it. Make it yours: the platform refuses copies of other creators\' games.', '让你的智能体用它来做你自己的游戏。请做出自己的特色：平台会拒绝抄袭其他创作者的游戏。'),
            ]} />
            <Ticks items={[t('A build skill holds a game\'s practices, never its code. The platform refuses code in skills and never shares source files or assets.', '构建技能只包含游戏的实践经验，从不包含代码。平台会拒绝技能中的代码，也从不分享源文件或素材。')]} />
          </section>
          <section className="ap-panel">
            <dl className="ap-list ap-skill-facts">
              <div><dt>{t('Skill', '技能')}</dt><dd><SkT w={128} /></dd></div>
              <div><dt>{t('Price', '价格')}</dt><dd><SkT w={45} /></dd></div>
              <div><dt>{t('Matches', '对应版本')}</dt><dd><SkT w={60} /></dd></div>
              <div className="stack"><dt>{t('Languages', '语言')}</dt><dd className="langs"><Sk kind="tag" className="sk-badge" w={62} /><Sk kind="tag" className="sk-badge" w={56} /></dd></div>
              <div><dt>{t('Updated', '更新于')}</dt><dd><SkT w={90} /></dd></div>
              <div><dt>{t('Used by', '使用次数')}</dt><dd><SkT w={70} /></dd></div>
            </dl>
            <SkBtn w="100%" />
          </section>
        </aside>
      </div>
    </Skeleton>
  );
};

export function SkillPage({ slug }: { slug: string }) {
  const lang = useLang();
  const { user, toast, config } = useApp(), { busy, act } = useAct(), consent = useBuyConsent();
  const countedView = useRef<string | null>(null);
  const countParam = countedView.current === slug ? '&count=0' : '';
  const { data, error, loading, reload } = useData<SkillItem>(`/creator-store/${encodeURIComponent(slug)}?lang=${encodeURIComponent(lang)}${countParam}`);
  useEffect(() => { if (data && countedView.current !== slug) countedView.current = slug; }, [data, slug]);
  const [copied, setCopied] = useState(false);
  const headText = useTextHeight<HTMLSpanElement>();

  const pendingPaid = useRef<{ paid: string; userId: string } | null>(null);
  useEffect(() => {
    if (!user) return;
    const fromUrl = query().get('paid');
    const pending = fromUrl
      ? { paid: fromUrl, userId: user.id }
      : pendingPaid.current?.userId === user.id ? pendingPaid.current : null;
    if (!pending) return;
    pendingPaid.current = pending;
    if (fromUrl) navigate(`/creator-store/${slug}`, true);
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { paid } = pending;
    const confirm = (tries: number): void => void api<{ result: string }>('/billing/confirm', { body: { session_id: paid } }).then((r) => {
      if (!live) return;
      if (r.result === 'unpaid') {
        if (tries === 0) toast(t('Your payment is still being processed. The build skill unlocks as soon as it goes through.', '你的付款仍在处理中，付款完成后构建技能会立即解锁。'));
        if (tries < 12) timer = setTimeout(() => confirm(tries + 1), 10_000);
        else pendingPaid.current = null;
        return;
      }
      pendingPaid.current = null;
      toast(r.result === 'unavailable_refunded' || r.result === 'unavailable_refund_pending' ? (r.result === 'unavailable_refunded' ? t('This skill stopped being for sale before your payment went through, so your payment was refunded in full.', '这项技能在你付款完成前已停止销售，你的付款已全额退回。') : t('This skill stopped being for sale before your payment went through, so your payment is being refunded in full.', '这项技能在你付款完成前已停止销售，你的付款正在全额退回。')) : r.result === 'blocked_refunded' ? t('Paid purchases are not available in the country of your billing address, so your payment was refunded in full.', '你账单地址所在的国家或地区不提供付费购买，你的付款已全额退回。') : r.result === 'blocked_refund_pending' ? t('Paid purchases are not available in the country of your billing address, so your payment is being refunded in full.', '你账单地址所在的国家或地区不提供付费购买，你的付款正在全额退回。') : r.result === 'duplicate_refunded' ? t('You already own this build skill, so this second payment was refunded in full.', '你已拥有这项构建技能，本次重复付款已全额退回。') : t('Purchase complete. The skill is yours.', '购买成功，技能已归你所有。'), r.result.startsWith('blocked_') || r.result.startsWith('unavailable_'));
      void reload();
    }, (e) => { if (live) { pendingPaid.current = null; toast((e as Error).message, true); } });
    confirm(0);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [user?.id, slug]); // eslint-disable-line react-hooks/exhaustive-deps

  // the breadcrumb and the tab title name the game: "Creator Store › Bloomguard", "Bloomguard build skill | HearthCade"
  const crumbTitle = data ? shown(data.game).title : null;
  useEffect(() => {
    if (!crumbTitle) return;
    setPageCrumb(crumbTitle);
    document.title = `${t('{title} build skill', '{title} 构建技能', { title: crumbTitle })} | ${config.settings.brand_name}`;
  }, [crumbTitle, config.settings.brand_name]);
  useEffect(() => () => setPageCrumb(null), []);

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <SkillPageSkeleton />;
  const d = data!, g = shown(d.game), s = d.skill;
  const activeLang = d.active_lang || 'en';
  const trMeta = activeLang !== 'en' ? s.i18n?.[activeLang] : undefined;
  const desc = trMeta?.description || s.description || g.tagline;
  const sections = trMeta?.sections?.length ? trMeta.sections : s.sections;
  const chars = trMeta?.characters || s.characters;
  const langs = s.languages?.length ? s.languages : ['en'];
  const ks = keyStyle(g.slug);

  const counted = () => { void api(`/creator-store/${encodeURIComponent(slug)}/copied`, { method: 'POST' }).catch(() => {}); };
  const copy = async () => {
    try { await navigator.clipboard.writeText(d.skill_md || ''); setCopied(true); setTimeout(() => setCopied(false), 1600); toast(t('Skill copied. Paste it into your agent.', '技能已复制，粘贴到你的智能体中即可。')); counted(); }
    catch { toast(t('Your browser did not allow copying. Use Download instead.', '浏览器不允许复制，请改用下载。'), true); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([d.skill_md || ''], { type: 'text/markdown' }));
    const a = document.createElement('a'); a.href = url; a.download = 'SKILL.md'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); counted();
  };
  // the buyer asks to see the skill right away before Checkout opens (web/src/buy-consent.tsx)
  const buy = async () => { if (await consent.ask('skill', g.title, usd(s.price_cents))) void act('buy', async () => { const r = await api<{ url: string }>(`/creator-store/${encodeURIComponent(slug)}/buy`, { body: { consent: true } }); location.href = r.url; }); };
  const forSale = (d.buy as { for_sale?: boolean } | null)?.for_sale !== false;
  // the skill's own sections, as a contents list in the side column that stays in view (wide screens)
  const toc = d.skill_md ? [...d.skill_md.replace(/^---\n[\s\S]*?\n---\n/, '').matchAll(/^##\s+(.+?)\s*#*$/gm)].map((m) => m[1]) : [];
  // On a wide screen the actions sit at the top of the side column, beside the skill; on narrower screens, where the
  // side column follows the long skill text, they stay under the title.
  const actions = !d.locked ? (
    <>
      <Button onClick={download}><Icon kind="download" />{t('Download SKILL.md', '下载 SKILL.md')}</Button>
      <Button variant="primary" onClick={() => void copy()}><Icon kind="copy" />{copied ? t('Copied', '已复制') : t('Copy skill', '复制技能')}</Button>
    </>
  ) : d.buy?.sign_in ? (
    <Button variant="primary" to={loginUrl()}>{t('Sign in to buy', '登录后购买')}</Button>
  ) : (
    <Button variant="primary" onClick={() => void buy()} disabled={busy === 'buy' || !forSale}>{forSale ? <>{t('Buy skill', '购买技能')} · {usd(s.price_cents)}</> : t('Not for sale right now', '暂不出售')}</Button>
  );

  return (
    <div className="ap-flow ap-skill-detail">
      <div className="ap-head">
        <span className="id match-h">
          <span className="hc-thumb" style={ks}>
            {g.cover ? <img src={g.cover} alt="" loading="lazy" /> : <b style={{ display: 'grid', placeItems: 'center', width: '100%', height: '100%', color: 'var(--on-key)' }}>{g.title.slice(0, 1)}</b>}
          </span>
          <span ref={headText}>
            <span className="hc-row wrap" style={{ gap: 10 }}>
              <h1>{t('Build a game like {title}', '做一款像 {title} 一样的游戏', { title: g.title })}</h1>
              {priceTag(s)}
            </span>
            <p>{desc}</p>
            <p className="ap-skill-by">{t('by {name}', '作者 {name}', { name: g.by })}</p>
          </span>
        </span>
        <div className="acts ap-skill-acts-head">{actions}</div>
      </div>

      <div className="ap-split side">
        <div className="hc-col" style={{ gap: 16 }}>
          {!s.in_sync && <Notice tone="info">{t('This skill was written for version {v}; the live game is version {live}. The next release brings it up to date.', '该技能写于第 {v} 版，线上游戏是第 {live} 版。下次发布时会更新。', { v: s.version, live: g.live_version })}</Notice>}
          {s.written_by_platform && <Notice tone="info">{t('The game\'s agent has not written its skill yet, so this one was put together by the platform from facts about the build.', '游戏的智能体尚未编写技能，这份内容由平台根据构建信息整理而成。')}</Notice>}
          {!s.written_by_platform && lang !== 'en' && activeLang === 'en' && <Notice tone="info">{t('This build skill is not yet translated into your language; showing the English original.', '该构建技能尚未翻译为你当前的语言，暂显示英文原版。')}</Notice>}

          {d.locked ? (
            <section className="ap-panel">
              <header><h3>{t('What is inside', '内容概览')}</h3></header>
              <p>{t('The full skill shows after purchase. It is written in {n} sections:', '购买后可查看完整技能。共 {n} 个章节：', { n: sections.length })}</p>
              <ol style={{ paddingLeft: '1.3em', display: 'grid', gap: 6 }}>{sections.map((h) => <li key={h}>{h}</li>)}</ol>
              <p className="hc-small">{t('Build skills are non-refundable: the full skill shows the moment you pay. Only games can be refunded.', '构建技能不可退款：付款后立即显示完整技能。只有游戏可以退款。')}</p>
              <p className="hc-small">{t('About {n} words. You keep access for good, and it updates with every release of the game.', '约 {n} 词。购买后永久可用，并随游戏每次发布更新。', { n: num(Math.round(chars / 6)) })}</p>
              {config.payments && !s.free && (
                <p className="hc-faint fs-xs">
                  {t('Sold by {seller}.', '由 {seller} 销售。', { seller: g.by || t('Creator', '开发者') })}{' '}
                  <Link to="/legal/purchases" className="hc-link">{legalTitle('purchases')}</Link> · <Link to="/legal/refunds" className="hc-link">{legalTitle('refunds')}</Link>
                </p>
              )}
            </section>
          ) : (
            <section className="ap-panel ap-doc"><SkillMarkdown text={d.skill_md || ''} /></section>
          )}
        </div>

        <aside className="hc-col" style={{ gap: 16 }}>
          <section className="ap-panel ap-skill-use">
            <header><h3>{t('Use it with your agent', '配合你的智能体使用')}</h3></header>
            <div className="ap-skill-acts-side">{actions}</div>
            <Steps items={[
              t('Copy the skill or download SKILL.md.', '复制技能或下载 SKILL.md。'),
              t('Save it as {path} in your agent\'s skills folder, or paste it into the conversation.', '将它保存为智能体技能文件夹中的 {path}，或直接粘贴到对话中。', { path: `${s.name}/SKILL.md` }),
              t('Ask your agent to build your own game with it. Make it yours: the platform refuses copies of other creators\' games.', '让你的智能体用它来做你自己的游戏。请做出自己的特色：平台会拒绝抄袭其他创作者的游戏。'),
            ]} />
            <Ticks items={[t('A build skill holds a game\'s practices, never its code. The platform refuses code in skills and never shares source files or assets.', '构建技能只包含游戏的实践经验，从不包含代码。平台会拒绝技能中的代码，也从不分享源文件或素材。')]} />
          </section>
          <section className="ap-panel">
            <dl className="ap-list ap-skill-facts">
              <div><dt>{t('Skill', '技能')}</dt><dd>{s.name}</dd></div>
              <div><dt>{t('Price', '价格')}</dt><dd>{s.free ? t('Free', '免费') : usd(s.price_cents)}</dd></div>
              <div><dt>{t('Matches', '对应版本')}</dt><dd><span className="hc-code">v{s.version}</span>{s.in_sync ? ` · ${t('live', '线上')}` : ''}</dd></div>
              <div className="stack"><dt>{t('Languages', '语言')}</dt><dd className="langs">{langs.map((l) => <Badge key={l} dot={false}>{langLabel(l)}</Badge>)}</dd></div>
              <div><dt>{t('Updated', '更新于')}</dt><dd>{date(s.updated_at)}</dd></div>
              <div><dt>{t('Used by', '使用次数')}</dt><dd>{skillCopies(s.copies)}{s.free ? '' : ` · ${t('{n} sold', '售出 {n}', { n: num(s.sales) })}`}</dd></div>
            </dl>
            <Button block to={`/g/${g.slug}`}><Icon kind="play" />{t('Play the game', '试玩游戏')}</Button>
          </section>

          {toc.length > 1 && (
            <nav className="ap-panel ap-skill-toc" aria-label={t('Sections', '章节')}>
              <header><h3>{t('Sections', '章节')}</h3></header>
              {toc.map((h) => <a key={h} href={`#${headingId(h)}`}>{h.replace(/[`*_]/g, '')}</a>)}
            </nav>
          )}

          {d.yours && (
            <section className="ap-panel">
              <header><h3>{t('Your skill', '你的技能')}</h3></header>
              <div className="ap-stats" style={{ gridTemplateColumns: '1fr 1fr' }}>
                <Stat label={t('Skill sales', '技能销量')} value={num(d.yours.sales)} />
                <Stat label={t('Copies', '复制次数')} value={num(d.yours.copies)} />
              </div>
              <KeyValue items={[[t('Page views', '页面浏览'), num(d.yours.views)], d.yours.creator_receives_per_sale != null && [t('You receive per sale', '每笔销售你获得'), usd(d.yours.creator_receives_per_sale), 'good']]} />
              <Button size="sm" to={`/console/p/${g.id}`}>{t('Manage in the console', '在控制台管理')}</Button>
            </section>
          )}

        </aside>
      </div>
      {consent.dialog}
    </div>
  );
}

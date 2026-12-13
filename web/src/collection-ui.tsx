// Curated collections (src/collections.js): /collections, /collections/:slug, game page "Add to list", and home staff picks.
import { useState, type ReactNode } from 'react';
import { api, coverProps, Fail, GameTile, Link, local, loginUrl, navigate, num, price, shown, t, useAct, useApp, useData, type GameCard } from './lib';
import { Badge, Button, EmptyState, Icon, Input, Modal, Textarea, keyStyle, wordFit } from './ui';
import { SectionHead } from './store';
import './follow.css';
import { Sk, Skeleton, SkBtn, SkLines, SkT } from './ui/skeleton';

interface ListSum { id: string; slug: string; title: string; description: string | null; public: boolean; staff_pick: boolean; followers: number; owner: { id: string; name: string }; games: number; covers: { slug: string; title: string; cover: string | null }[]; hidden?: boolean }
interface Browse { staff: ListSum[]; popular: ListSum[]; mine: ListSum[]; following: ListSum[] }

function ListCard({ l }: { l: ListSum }) {
  const slots = [0, 1, 2];
  return (
    <Link to={`/collections/${l.slug}`} className="pl-stack">
      <span className="fan" aria-hidden="true">
        {slots.map((i) => {
          const c = l.covers[i];
          const ks = keyStyle(c ? c.slug : `${l.slug}-${i}`);
          return c?.cover ? (
            <img key={i} {...coverProps(c.cover)} alt="" loading="lazy" style={ks} />
          ) : (
            <span key={i} className="fan-fill" style={{ ...ks, display: 'grid', placeItems: 'center', color: 'var(--on-key)', fontFamily: 'var(--font-display)', fontWeight: 900, fontSize: 28 }}>
              {c ? c.title.slice(0, 1).toUpperCase() : ''}
            </span>
          );
        })}
      </span>
      <div className="hc-col" style={{ gap: 6 }}>
        <b>{l.title}</b>
        <small>
          {l.games === 1 ? t('1 game', '1 款游戏') : t('{n} games', '{n} 款游戏', { n: num(l.games) })} · {l.owner.name}
          {l.followers ? ` · ${l.followers === 1 ? t('1 follower', '1 位关注者') : t('{n} followers', '{n} 位关注者', { n: num(l.followers) })}` : ''}
        </small>
        {(l.staff_pick || !l.public) && (
          <span className="hc-row" style={{ gap: 6, marginTop: 2 }}>
            {l.staff_pick && <Badge tone="good">{t('Staff pick', '编辑精选')}</Badge>}
            {!l.public && <Badge>{t('Private', '私密')}</Badge>}
          </span>
        )}
      </div>
    </Link>
  );
}
const ListGrid = ({ lists }: { lists: ListSum[] }) => <div className="pl-grid">{lists.map((l) => <ListCard key={l.id} l={l} />)}</div>;

/** Home: the staff's lists. */
export function StaffLists() {
  const { data } = useData<{ lists: ListSum[] }>('/collections/featured');
  if (!data?.lists.length) return null;
  return (
    <section className="pl-sec">
      <SectionHead title={t('Staff picks', '编辑精选')} note={t('Lists of games put together by the HearthCade team.', 'HearthCade 团队整理的游戏清单。')} to="/collections" />
      <ListGrid lists={data.lists.slice(0, 3)} />
    </section>
  );
}

export function CollectionsPage() {
  const { user } = useApp(), { busy, act } = useAct(), { data, error, reload } = useData<Browse>('/collections');
  const [title, setTitle] = useState<string | null>(null);
  if (error && !data) return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  const create = () => title !== null && act('new', async () => { const r = await api<{ slug: string }>('/collections', { body: { title } }); navigate(`/collections/${r.slug}`); });
  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      <CollectionsHero action={user ? (title === null && <Button variant="ink" onClick={() => setTitle('')}><Icon kind="plus" />{t('New list', '新建清单')}</Button>)
        : <Button variant="ink" to={loginUrl('/collections')}>{t('Sign in to make a list', '登录后创建清单')}</Button>} />

      {title !== null && (
        <form className="hc-surface hc-pad hc-row wrap" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <Input style={{ flex: '1 1 280px' }} value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder={t('Title, such as Best 10-minute puzzlers', '标题，例如：最佳十分钟解谜游戏')} aria-label={t('Title', '标题')} autoFocus />
          {/* the two buttons stay together: on a narrow screen they drop below the title as one row */}
          <div className="hc-row" style={{ flex: 'none', flexWrap: 'nowrap' }}>
            <Button variant="ink" type="submit" disabled={busy === 'new' || !title.trim()}>{t('Create', '创建')}</Button>
            <Button variant="ghost" onClick={() => setTitle(null)}>{t('Cancel', '取消')}</Button>
          </div>
        </form>
      )}

      {!data ? <Skeleton><ListsBodySkeleton /></Skeleton> : (
        <>
          {!!data.mine.length && <section className="pl-sec"><SectionHead title={t('Your lists', '你的清单')} /><ListGrid lists={data.mine} /></section>}
          {!!data.following.length && <section className="pl-sec"><SectionHead title={t('Lists you follow', '你关注的清单')} /><ListGrid lists={data.following} /></section>}
          {!!data.staff.length && <section className="pl-sec"><SectionHead title={t('Staff picks', '编辑精选')} /><ListGrid lists={data.staff} /></section>}
          <section className="pl-sec">
            <SectionHead title={t('Most followed', '最受关注')} />
            {data.popular.length ? <ListGrid lists={data.popular} /> : <EmptyState title={t('No lists yet', '还没有清单')}>{t('Make the first one: pick a few games you love and say why.', '来创建第一份清单吧：挑几款你喜欢的游戏，说说理由。')}</EmptyState>}
          </section>
        </>
      )}
    </div>
  );
}

interface ListView { collection: ListSum; games: (GameCard & { note: string | null })[]; mine: boolean; following: boolean }

export function CollectionPage({ slug }: { slug: string }) {
  const { user, toast } = useApp(), { busy, act } = useAct(), { data, error, reload } = useData<ListView>(`/collections/${encodeURIComponent(slug)}`);
  const [edit, setEdit] = useState<{ title: string; description: string; public: boolean } | null>(null), [note, setNote] = useState<{ id: string; text: string } | null>(null);
  if (error && !data) return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  if (!data) return <CollectionSkeleton />;
  const l = data.collection, base = `/collections/${encodeURIComponent(slug)}`;
  const follow = () => { if (!user) return navigate(loginUrl(base)); void act('follow', async () => { await api(`${base}/follow`, { body: { on: !data.following } }); await reload(); }); };
  const share = async () => { const url = location.origin + base; try { if (typeof navigator.share === 'function') await navigator.share({ title: l.title, url }); else { await navigator.clipboard.writeText(url); toast(t('Link copied.', '链接已复制。')); } } catch { /* closed */ } };
  const save = () => edit && act('save', async () => { await api(base, { method: 'PUT', body: edit }); setEdit(null); await reload(); }, t('Saved.', '已保存。'));
  const remove = () => act('del', async () => { await api(base, { method: 'DELETE' }); navigate('/collections'); }, t('The list is deleted.', '清单已删除。'));
  const drop = (id: string) => act('drop', async () => { await api(`${base}/games/${id}`, { method: 'DELETE' }); await reload(); });
  const move = (i: number, d: number) => act('move', async () => { const ids = data.games.map((g) => g.id); [ids[i], ids[i + d]] = [ids[i + d], ids[i]]; await api(`${base}/order`, { method: 'PUT', body: { ids } }); await reload(); });
  const saveNote = () => note && act('note', async () => { await api(`${base}/games`, { body: { game: note.id, note: note.text } }); setNote(null); await reload(); });
  const admin = user?.role === 'admin';
  const moderate = (body: { staff_pick?: boolean; hidden?: boolean }, done: string) => act('mod', async () => { await api(`/admin/collections/${encodeURIComponent(l.slug)}`, { method: 'PUT', body }); await reload(); }, done);

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      <section className="pl-hero pl-collection-hero">
        <div className="hc-row wrap">
          <span className="hc-avatar sm" style={keyStyle(l.owner.id)} aria-hidden="true">{(l.owner.name || '?').slice(0, 1).toUpperCase()}</span>
          <span className="hc-mute">
            <Link className="hc-link" to={`/u/${encodeURIComponent(l.owner.id)}`}>{l.owner.name}</Link>
            {' · '}{l.games === 1 ? t('1 game', '1 款游戏') : t('{n} games', '{n} 款游戏', { n: num(l.games) })}
            {l.followers ? ` · ${l.followers === 1 ? t('1 follower', '1 位关注者') : t('{n} followers', '{n} 位关注者', { n: num(l.followers) })}` : ''}
          </span>
          {l.staff_pick && <Badge tone="good">{t('Staff pick', '编辑精选')}</Badge>}
          {!l.public && <Badge>{t('Private', '私密')}</Badge>}
        </div>
        <h1 className="hc-display" title={l.title} style={wordFit(l.title)}>{l.title}</h1>
        {!edit && l.description && <p>{l.description}</p>}
        <div className="hc-row wrap">
          {!data.mine && (
            <Button variant={data.following ? 'secondary' : 'ink'} onClick={follow} disabled={busy === 'follow'}>
              <Icon kind="heart" />
              {data.following ? t('Following', '已关注') : t('Follow', '关注')}
            </Button>
          )}
          {l.public && <Button onClick={() => void share()}><Icon kind="share" />{t('Share', '分享')}</Button>}
          {data.mine && !edit && <Button variant="secondary" onClick={() => setEdit({ title: l.title, description: l.description || '', public: l.public })}>{t('Edit', '编辑')}</Button>}
        </div>
      </section>

      {admin && !data.mine && (
        <div className="hc-surface hc-pad hc-row wrap" style={{ justifyContent: 'space-between' }}>
          <span className="hc-small">{t('Admin: staff picks appear on the home page.', '管理：编辑精选会显示在首页。')}</span>
          <div className="hc-row wrap">
            {l.public && !l.hidden && <Button size="sm" onClick={() => void moderate({ staff_pick: !l.staff_pick }, l.staff_pick ? t('No longer a staff pick.', '已取消编辑精选。') : t('Marked as a staff pick.', '已设为编辑精选。'))} disabled={busy === 'mod'}>{l.staff_pick ? t('Remove staff pick', '取消编辑精选') : t('Make staff pick', '设为编辑精选')}</Button>}
            <Button size="sm" variant="ghost" onClick={() => void moderate({ hidden: !l.hidden }, l.hidden ? t('The list is back up.', '清单已恢复。') : t('The list is taken down.', '清单已下架。'))} disabled={busy === 'mod'}>{l.hidden ? t('Put the list back up', '恢复清单') : t('Take the list down', '下架清单')}</Button>
          </div>
        </div>
      )}

      {l.hidden && <p className="hc-small" style={{ color: 'var(--bad)' }}>{t('This list was taken down by the HearthCade team. Only you can see it.', '此清单已被 HearthCade 团队下架，只有你能看到。')}</p>}

      {edit && (
        <section className="hc-surface hc-pad hc-col" style={{ gap: 14 }}>
          <Input value={edit.title} maxLength={80} onChange={(e) => setEdit({ ...edit, title: e.target.value })} aria-label={t('Title', '标题')} />
          <Textarea rows={3} maxLength={600} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} placeholder={t('What makes these games belong together?', '这些游戏为什么放在一起？')} aria-label={t('Description', '描述')} />
          <label className="hc-row hc-small"><input className="hc-check" type="checkbox" checked={edit.public} onChange={(e) => setEdit({ ...edit, public: e.target.checked })} /> {t('Public: anyone with the link can see and follow it', '公开：任何拿到链接的人都能查看和关注')}</label>
          <div className="hc-row wrap">
            <Button size="sm" variant="ink" onClick={() => void save()} disabled={busy === 'save' || !edit.title.trim()}>{t('Save', '保存')}</Button>
            <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>{t('Cancel', '取消')}</Button>
            <span className="hc-spacer" />
            <Button size="sm" variant="danger" onClick={() => void remove()} disabled={busy === 'del'}>{t('Delete list', '删除清单')}</Button>
          </div>
        </section>
      )}

      {data.games.length ? (
        <section className="pl-sec">
          <div className="hc-col" style={{ gap: 12 }}>
            {data.games.map((raw, i) => {
              const g = shown(raw);
              const ks = keyStyle(g.slug);
              return (
                <div key={raw.id} className="pl-lrow pl-list-rank" style={ks}>
                  <b className="hc-display">{i + 1}</b>
                  <Link to={`/g/${g.slug}`} className="hc-thumb" style={ks} aria-label={g.title}>
                    {g.cover ? <img {...coverProps(g.cover, '96px')} alt="" loading="lazy" /> : <b style={{ display: 'grid', placeItems: 'center', width: '100%', height: '100%', color: 'var(--on-key)' }}>{g.title.slice(0, 1)}</b>}
                  </Link>
                  <div style={{ minWidth: 0 }}>
                    <Link to={`/g/${g.slug}`}><b>{local(raw, 'title')}</b></Link>
                    <small>{price(g.price_cents)}{g.rating != null ? ` · ★ ${g.rating.toFixed(1)}` : ''}{g.tagline ? ` · ${g.tagline}` : ''}</small>
                    {note?.id === raw.id ? (
                      <div className="hc-col" style={{ gap: 8, marginTop: 8 }}>
                        <Textarea rows={2} maxLength={140} value={note.text} onChange={(e) => setNote({ id: raw.id, text: e.target.value })} aria-label={t('Note', '备注')} autoFocus />
                        <div className="hc-row"><Button size="sm" variant="ink" onClick={() => void saveNote()} disabled={busy === 'note'}>{t('Save', '保存')}</Button><Button size="sm" variant="ghost" onClick={() => setNote(null)}>{t('Cancel', '取消')}</Button></div>
                      </div>
                    ) : raw.note && <p className="hc-small" style={{ marginTop: 6, color: 'var(--text-2)' }}>“{raw.note}”</p>}
                    {data.mine && note?.id !== raw.id && (
                      <div className="hc-row wrap" style={{ gap: 10, marginTop: 8 }}>
                        <button type="button" className="hc-link hc-small" onClick={() => setNote({ id: raw.id, text: raw.note || '' })}>{raw.note ? t('Edit note', '编辑备注') : t('Add a note', '添加备注')}</button>
                        {i > 0 && <button type="button" className="hc-link hc-small" onClick={() => void move(i, -1)} aria-label={t('Move earlier', '前移')}>↑</button>}
                        {i < data.games.length - 1 && <button type="button" className="hc-link hc-small" onClick={() => void move(i, 1)} aria-label={t('Move later', '后移')}>↓</button>}
                        <button type="button" className="hc-link hc-small" onClick={() => void drop(raw.id)}>{t('Remove', '移除')}</button>
                      </div>
                    )}
                  </div>
                  <Button to={`/g/${g.slug}`} size="sm" variant="key" style={ks}>{t('View', '查看')}</Button>
                </div>
              );
            })}
          </div>
        </section>
      ) : (
        <EmptyState title={t('No games on this list yet', '此清单还没有游戏')} action={data.mine ? <Button to="/browse" variant="ink">{t('Browse games', '浏览游戏')}</Button> : undefined}>{data.mine ? t('Open a game\'s page and choose Add to list.', '打开游戏页面，选择"加入清单"。') : null}</EmptyState>
      )}
    </div>
  );
}

/** The game page's "Add to list": tick the viewer's lists, or start a new one with this game. */
export function AddToList({ slug, block = true }: { slug: string; block?: boolean }) {
  const { user, toast } = useApp(), { busy, act } = useAct();
  const [open, setOpen] = useState(false), [title, setTitle] = useState('');
  const { data, error, reload } = useData<{ lists: { id: string; slug: string; title: string; public: boolean; has: boolean }[] }>(open && user ? `/me/lists?game=${encodeURIComponent(slug)}` : null);
  if (!user) return <Button variant="tint" block={block} to={loginUrl(`/g/${encodeURIComponent(slug)}`)} icon={<Icon kind="plus" />}>{t('Add to list', '加入清单')}</Button>;
  const toggle = (l: { slug: string; title: string; has: boolean }) => act('t' + l.slug, async () => {
    if (l.has) await api(`/collections/${l.slug}/games/${encodeURIComponent(slug)}`, { method: 'DELETE' }); else await api(`/collections/${l.slug}/games`, { body: { game: slug } });
    await reload(); toast(l.has ? t('Removed from {title}.', '已从「{title}」移除。', { title: l.title }) : t('Added to {title}.', '已加入「{title}」。', { title: l.title }));
  });
  const create = () => act('new', async () => { const r = await api<{ slug: string; title: string }>('/collections', { body: { title, game: slug } }); setTitle(''); await reload(); toast(t('Added to {title}.', '已加入「{title}」。', { title: r.title })); });
  return (
    <>
      <Button variant="tint" block={block} onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open} icon={<Icon kind="plus" />}>{t('Add to list', '加入清单')}</Button>
      {open && (
        <Modal title={t('Add to list', '加入清单')} onClose={() => setOpen(false)}>
          <div className="hc-col" style={{ gap: 14 }}>
            {error ? <Fail error={error} retry={reload} /> : !data && <Skeleton className="hc-col" style={{ gap: 14 }}>{[0, 1, 2].map((i) => <span key={i} className="hc-row hc-small"><Sk kind="tag" w={18} h={18} /><SkT w={`${40 + i * 12}%`} /></span>)}</Skeleton>}
            {data?.lists.map((l) => (
              <label key={l.id} className="hc-row hc-small" style={{ cursor: 'pointer' }}>
                <input className="hc-check" type="checkbox" checked={l.has} disabled={!!busy} onChange={() => void toggle(l)} />
                <span className="clip" title={l.title} style={{ flex: 1 }}>{l.title}</span>
                {!l.public && <span className="hc-mute">{t('Private', '私密')}</span>}
              </label>
            ))}
            <form className="hc-row" onSubmit={(e) => { e.preventDefault(); if (!busy && title.trim()) void create(); }}>
              <Input style={{ flex: 1, minHeight: 38 }} value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder={t('New list', '新建清单')} aria-label={t('New list title', '新清单标题')} />
              <Button size="sm" variant="ink" type="submit" disabled={!!busy || !title.trim()}>{t('Create', '创建')}</Button>
            </form>
          </div>
        </Modal>
      )}
    </>
  );
}

function CollectionsHero({ action }: { action: ReactNode }) {
  return (
    <section className="pl-hero">
      <h1 className="hc-display">{t('Collections', '合集')}</h1>
      <p>{t('Games picked by players and staff, a few at a time. Follow the ones you like, or make your own.', '由玩家和编辑精心挑选的游戏清单。关注你喜欢的，或者自己整理一份。')}</p>
      <div className="hc-row wrap">{action}</div>
    </section>
  );
}

const ListsBodySkeleton = () => (
  <section className="pl-sec">
    <SectionHead title={t('Most followed', '最受关注')} />
    <div className="pl-grid">
      {[0, 1, 2, 3].map((i) => <div key={i} className="pl-stack">
        <span className="fan">{[0, 1, 2].map((j) => <Sk key={j} className="fan-fill" kind="art" />)}</span>
        <div className="hc-col" style={{ gap: 6 }}><b><SkT w="76%" /></b><small><SkT w="64%" /></small></div>
      </div>)}
    </div>
  </section>
);

export const CollectionsSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <CollectionsHero action={<SkBtn w={172} />} />
    <ListsBodySkeleton />
  </Skeleton>
);

export const CollectionSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <section className="pl-hero pl-collection-hero">
      <div className="hc-row wrap"><span className="hc-avatar sm sk" /><span className="hc-mute"><SkT w={148} /></span></div>
      <h1 className="hc-display"><SkT w="min(420px, 86%)" /></h1>
      <p><SkLines lines={2} w="min(540px, 92vw)" /></p>
      <div className="hc-row wrap"><SkBtn w={102} /><SkBtn w={92} /></div>
    </section>
    <section className="pl-sec">
      <div className="hc-col" style={{ gap: 12 }}>
        {[0, 1, 2, 3].map((i) => <div key={i} className="pl-lrow pl-list-rank">
          <b className="hc-display"><SkT w="1ch" /></b><Sk kind="art" className="hc-thumb" />
          <div><b><SkT w="min(220px, 80%)" /></b><small><SkT w="min(320px, 95%)" /></small></div>
          <SkBtn size="sm" w={92} className="hc-btn" />
        </div>)}
      </div>
    </section>
  </Skeleton>
);

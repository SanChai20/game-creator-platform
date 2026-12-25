// Bundles (src/bundles.js): public bundle page (/bundles/:slug), game page bundle lines, and Creator console bundle editor.
import { useEffect, useState } from 'react';
import { api, dateTime, Fail, GameTile, Link, loginUrl, num, price, t, useAct, useApp, useData, gbp, type GameCard } from './lib';
import { Badge, Button, Field, Input, Label, Notice, Textarea, keyStyle, setDocumentKeyColor } from './ui';
import './follow.css';
import { SkGame } from './skeletons';
import { Sk, SkBtn, Skeleton, SkLines, SkT } from './ui/skeleton';

interface View {
  bundle: { slug: string; title: string; description: string | null; percent_off: number; owner: { id: string; name: string } };
  games: { game: GameCard; owned: boolean; discounted: boolean; price_cents: number }[];
  owned: number; settled_owned?: number; total: number; rest_cents: number; rest_regular_cents: number; unlocks_at?: number | null;
}
export interface BundleLine { slug: string; title: string; percent_off: number; games: number; owned: number; settled_owned?: number; applies: boolean; unlocks_at?: number | null }

export function BundlePage({ slug }: { slug: string }) {
  const { user } = useApp(), { data, error, reload } = useData<View>(`/bundles/${encodeURIComponent(slug)}`);
  useEffect(() => {
    if (data) setDocumentKeyColor(data.games[0]?.game.slug || data.bundle.slug);
  }, [data]);
  if (error && !data) return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  if (!data) return <BundleSkeleton signedIn={!!user} />;
  const b = data.bundle, left = data.total - data.owned;
  const ks = keyStyle(data.games[0]?.game.slug || b.slug);

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      <section className="pl-hero pl-collection-hero">
        <Badge tone="key" style={{ ...ks, width: 'max-content' }}>
          {t('Complete the set: {pct}% off', '集齐优惠：{pct}% 折扣', { pct: b.percent_off })}
        </Badge>
        <h1 className="hc-display" title={b.title}>{b.title}</h1>
        <p>
          {t('By', '作者')} <Link className="hc-link" to={`/creator/${encodeURIComponent(b.owner.id)}`}>{b.owner.name}</Link>
          {b.description ? ` · ${b.description}` : ''}
        </p>
      </section>

      <div className="pl-cols">
        <section className="pl-grid pl-bundle-games">
          {data.games.map((x) => (
            <div key={x.game.id} className="hc-col" style={{ gap: 8 }}>
              <GameTile g={x.game} />
              <div className="hc-row" style={{ gap: 8 }}>
                {x.owned ? <Badge tone="good">{t('Owned', '已拥有')}</Badge>
                  : x.discounted ? <><b>{price(x.price_cents)}</b><span className="hc-small">{t('your bundle price', '你的合集价')}</span></>
                  : <span className="hc-small">{price(x.price_cents)}</span>}
              </div>
            </div>
          ))}
        </section>

        <aside>
          <div className="pl-bundle-total">
            <span style={{ opacity: 0.72, fontWeight: 600 }}>
              {t('{n} games', '{n} 款游戏', { n: num(data.total) })}
            </span>
            {user && left > 0 ? (
              <div className="price">
                {gbp(data.rest_cents)}
                {data.rest_cents < data.rest_regular_cents && <s>{gbp(data.rest_regular_cents)}</s>}
              </div>
            ) : (
              <div className="price">-{b.percent_off}%</div>
            )}
            <p style={{ opacity: 0.85, lineHeight: 1.55 }}>
              {!user ? t('Own any game here and the rest are {pct}% off for you.', '拥有其中任意一款，其余游戏即可享受 {pct}% 折扣。', { pct: b.percent_off })
                : left === 0 ? t('You own every game in this bundle.', '你已拥有本合集中的全部游戏。')
                : data.owned && (data.settled_owned ?? data.owned) > 0 ? t('You own {n} of {total}. The rest are {pct}% off for you.', '你已拥有 {n}/{total} 款，其余游戏可享 {pct}% 折扣。', { n: num(data.owned), total: num(data.total), pct: b.percent_off })
                : data.owned && data.unlocks_at ? t('You own {n} of {total}. Your {pct}% discount on the rest unlocks at {time} (once the 24-hour refund period ends).', '你已拥有 {n}/{total} 款。其余游戏的 {pct}% 折扣将在 {time}（24 小时退款期结束后）解锁。', { n: num(data.owned), total: num(data.total), pct: b.percent_off, time: dateTime(data.unlocks_at) })
                : data.owned ? t('You own {n} of {total}. The {pct}% discount applies once a copy is no longer waiting on a refund or dispute.', '你已拥有 {n}/{total} 款。当已拥有游戏不再处于退款或争议期后，其余游戏即可享受 {pct}% 折扣。', { n: num(data.owned), total: num(data.total), pct: b.percent_off })
                : t('Buy any game here and the rest are {pct}% off for you.', '购买其中任意一款，其余游戏即可享受 {pct}% 折扣。', { pct: b.percent_off })}
            </p>
            {data.owned > 0 && (
              <Notice tone="good" style={{ background: 'rgb(var(--good-rgb) / .22)', color: 'inherit' }}>
                {t('You own {n} of {total}.', '你已拥有 {n}/{total} 款。', { n: num(data.owned), total: num(data.total) })}
              </Notice>
            )}
            {!user ? (
              <Button size="lg" block to={loginUrl(`/bundles/${b.slug}`)}>{t('Sign in', '登录')}</Button>
            ) : (
              <span className="hc-small" style={{ opacity: 0.7 }}>{t('Each game is bought on its own.', '每款游戏单独购买。')}</span>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

/** On a paid game's page: the bundles it is in, and whether this player's price is lowered by one. */
export function BundleLines({ lines }: { lines: BundleLine[] }) {
  if (!lines.length) return null;
  return (
    <div className="hc-col" style={{ gap: 8 }}>
      {lines.map((l) => (
        <p key={l.slug} className="hc-small">
          <Link to={`/bundles/${l.slug}`} className="hc-link" style={{ fontWeight: 700 }}>{l.title}</Link>{' · '}
          {l.applies ? t('you own {n} of {total}: {pct}% off the rest', '你已拥有 {n}/{total} 款：其余 {pct}% 折扣', { n: l.owned, total: l.games, pct: l.percent_off })
            : l.owned > 0 && l.unlocks_at ? t('you own {n} of {total}: {pct}% off the rest unlocks at {time}', '你已拥有 {n}/{total} 款：其余 {pct}% 折扣将在 {time} 解锁', { n: l.owned, total: l.games, pct: l.percent_off, time: dateTime(l.unlocks_at) })
            : t('bundle of {n}: own one, get {pct}% off the rest', '{n} 款合集：拥有一款，其余 {pct}% 折扣', { n: l.games, pct: l.percent_off })}
        </p>
      ))}
    </div>
  );
}

interface Mine { bundles: { id: string; slug: string; title: string; description: string | null; percent_off: number; games: { id: string; slug: string; title: string; price_cents: number; status: string }[] }[]; games: { id: string; slug: string; title: string; price_cents: number; status: string }[] }

/** Skeleton matching BundlesCard while bundles load or on ProjectSkeleton. */
export const BundlesCardSkeleton = ({ bare }: { bare?: boolean } = {}) => {
  const body = (
    <>
      <header>
        <h3>{t('Bundles', '合集')}</h3>
        <span className="hc-spacer" />
        <SkBtn size="sm" w={98} />
      </header>
      <p>{t('Group your paid games. Each is still bought on its own, and a player who owns one of them gets your discount on the rest.', '将你的付费游戏组成合集。每款游戏仍单独购买，已拥有其中一款的玩家购买其余游戏时可享受你设置的折扣。')}</p>
      <p className="hc-small"><SkT w={210} /></p>
    </>
  );
  return bare ? <section className="ap-panel" aria-hidden="true">{body}</section> : <Skeleton className="ap-panel">{body}</Skeleton>;
};

/** The console panel on a game's selling tab: the bundles this game is in, and a form for a new one. */
export function BundlesCard({ id, paid }: { id: string; paid: boolean }) {
  const { busy, act } = useAct();
  const { data, reload } = useData<Mine>(paid ? '/console/bundles' : null);
  const [form, setForm] = useState<{ edit: string | null; title: string; description: string; pct: string; games: string[] } | null>(null);
  if (!paid) return null;
  if (!data) return <BundlesCardSkeleton />;
  const games = data.games || [];
  const here = (data.bundles || []).filter((b) => b.games.some((g) => g.id === id));
  const save = () => form && act('bundle', async () => {
    const body = { title: form.title, description: form.description, percent_off: Number(form.pct), games: form.games };
    if (form.edit) await api(`/console/bundles/${form.edit}`, { method: 'PUT', body }); else await api('/console/bundles', { body });
    setForm(null); await reload();
  }, form.edit ? t('The bundle is saved.', '合集已保存。') : t('The bundle is ready.', '合集已创建。'));
  const remove = (bid: string) => act('rm', async () => { await api(`/console/bundles/${bid}`, { method: 'DELETE' }); await reload(); }, t('The bundle is removed.', '合集已删除。'));
  const toggle = (g: string) => form && setForm({ ...form, games: form.games.includes(g) ? form.games.filter((x) => x !== g) : [...form.games, g] });
  const ok = form && form.title.trim() && Number(form.pct) >= 5 && Number(form.pct) <= 60 && form.games.length >= 2 && form.games.length <= 10;

  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Bundles', '合集')}</h3>
        <span className="hc-spacer" />
        {!form && games.length >= 2 && (
          <Button size="sm" variant="primary" onClick={() => setForm({ edit: null, title: '', description: '', pct: '20', games: [id] })}>
            {t('New bundle', '新建合集')}
          </Button>
        )}
      </header>
      <p>{t('Group your paid games. Each is still bought on its own, and a player who owns one of them gets your discount on the rest.', '将你的付费游戏组成合集。每款游戏仍单独购买，已拥有其中一款的玩家购买其余游戏时可享受你设置的折扣。')}</p>

      {here.length > 0 && (
        <div className="ap-list">
          {here.map((b) => (
            <div key={b.id}>
              <span>
                <Link to={`/bundles/${b.slug}`} className="hc-link"><b>{b.title}</b></Link>
                <small>{b.games.map((g) => g.title).join(' · ')}</small>
              </span>
              <span className="r hc-row">
                <Badge tone="good">{t('{pct}% off', '{pct}% 折扣', { pct: b.percent_off })}</Badge>
                <Button size="sm" onClick={() => setForm({ edit: b.id, title: b.title, description: b.description || '', pct: String(b.percent_off), games: b.games.map((g) => g.id) })}>{t('Edit', '编辑')}</Button>
                <Button size="sm" variant="ghost" onClick={() => void remove(b.id)} disabled={busy === 'rm'}>{t('Remove', '移除')}</Button>
              </span>
            </div>
          ))}
        </div>
      )}

      {!form && games.length < 2 && (
        <p className="hc-small">{t('A bundle needs at least 2 of your paid games.', '合集至少需要 2 款你的付费游戏。')}</p>
      )}

      {form && (
        <div className="ap-form">
          <Field label={t('Title', '标题')} help={t('The name of the bundle, shown on its page and on each game in it.', '合集的名称，会显示在合集页面和其中每款游戏的页面上。')}><Input value={form.title} maxLength={80} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder={t('Title, such as The Star Hop trilogy', '标题，例如：星跳三部曲')} autoFocus /></Field>
          <Field label={t('Description', '描述')} help={t('A few lines for buyers on why these games belong together. Optional.', '给买家看的几句话，说明这些游戏为什么放在一起。可选。')}><Textarea rows={2} maxLength={600} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder={t('What ties these games together? (optional)', '这些游戏有什么关联？（可选）')} /></Field>
          <div className="hc-row">
            <Label help={t('A buyer who owns some games in the bundle pays for the rest at this discount, from 5% to 60%.', '已拥有合集中部分游戏的买家，购买其余游戏时可享受此折扣，可设 5% 到 60%。')}>{t('% off the rest', '其余游戏折扣 %')}</Label>
            <Input mono inputMode="numeric" value={form.pct} onChange={(e) => setForm({ ...form, pct: e.target.value.replace(/[^0-9]/g, '') })} style={{ width: 88 }} />
          </div>
          <Label help={t('Tick 2 to 10 of your paid games. Each one shows the bundle on its page.', '勾选 2 到 10 款你的付费游戏。每款游戏的页面上都会显示这个合集。')}><span className="hc-small">{t('Games in the bundle', '合集中的游戏')}</span></Label>
          <div className="hc-col" style={{ gap: 8 }}>
            {games.map((g) => (
              <label key={g.id} className="hc-row hc-small" style={{ cursor: 'pointer' }}>
                <input className="hc-check" type="checkbox" checked={form.games.includes(g.id)} onChange={() => toggle(g.id)} />
                <span className="clip" style={{ flex: 1 }}>{g.title}</span>
                <span className="hc-mute">{price(g.price_cents)}{g.status !== 'live' ? ` · ${t('not live', '未上线')}` : ''}</span>
              </label>
            ))}
          </div>
          <span className="hc-small">{t('{n} games chosen (2 to 10). Discount 5 to 60%.', '已选 {n} 款（2 到 10 款）。折扣 5% 到 60%。', { n: form.games.length })}</span>
          <div className="hc-row"><Button size="sm" variant="primary" onClick={() => void save()} disabled={busy === 'bundle' || !ok}>{form.edit ? t('Save', '保存') : t('Create', '创建')}</Button><Button size="sm" variant="ghost" onClick={() => setForm(null)}>{t('Cancel', '取消')}</Button></div>
        </div>
      )}
    </section>
  );
}

export const BundleSkeleton = ({ signedIn = false }: { signedIn?: boolean }) => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <section className="pl-hero pl-collection-hero">
      <Sk kind="tag" w={176} className="sk-badge" />
      <h1 className="hc-display"><SkT w="min(420px, 86%)" /></h1>
      <p><SkLines lines={2} w="min(540px, 92vw)" /></p>
    </section>
    <div className="pl-cols">
      <section className="pl-grid pl-bundle-games">
        {[0, 1, 2].map((i) => <div key={i} className="hc-col" style={{ gap: 8 }}>
          <SkGame />
          <div className="hc-row"><span className="hc-small"><SkT w={72} /></span></div>
        </div>)}
      </section>
      <aside><div className="pl-bundle-total">
        <span><SkT w={62} /></span>
        <div className="price"><SkT w="2.6ch" /></div>
        <p><SkLines lines={2} /></p>
        {signedIn ? <span className="hc-small"><SkT w={172} /></span> : <SkBtn size="lg" w="100%" />}
      </div></aside>
    </div>
  </Skeleton>
);

// HearthCade 2027 · Key Colour Categories & Single Category page
// .pl-tiles solid colour plates + Key Colour category banner (.pl-prof) that recolours `:root --key`.
import { useEffect, useMemo, useState } from 'react';
import { api, genreName, Link, num, t, tagGroupName, useData, useLang, type GameCard } from '../lib';
import { Button, Chip, Icon, keyColorFor, keyStyle, wordFit, setDocumentKeyColor } from '../ui';
import { SkPosterRail, SkShelf, SkTiles } from '../skeletons';
import { SkBtn, SkT } from '../ui/skeleton';
import { Cartridge, PosterRail, Shelf, useGenres } from '../store';
import { Catalogue } from './Browse';

export function Categories({ pending }: { pending?: boolean } = {}) {
  const loaded = useGenres(), loading = pending || loaded === null, genres = loading ? [] : loaded, [q, setQ] = useState(''), lang = useLang();
  const list = useMemo(() => {
    const f = q.trim().toLowerCase();
    return genres.filter((g) => !f || g.tag.includes(f) || genreName(g.tag).toLowerCase().includes(f));
  }, [genres, q, lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const summary = t('{n} genres and tags, biggest first. Each one brings its own key colour.', '共 {n} 个类型与标签，按游戏数量排序，每个分类都有自己的主色。', { n: num(genres.length) });

  const az = useMemo(
    () => ['genre', 'theme', 'mood', 'gameplay', 'players', 'style']
      .map((k) => [k, list.filter((g) => (g.group || 'genre') === k).sort((a, b) => genreName(a.tag).localeCompare(genreName(b.tag)))] as const)
      .filter(([, l]) => l.length),
    [list],
  );

  return (
    <>
      <section className="pl-hero">
        <h1 className="hc-display">{t('Discover by category', '按分类发现')}</h1>
        <p>{loading ? <span className="sk" style={{ color: 'transparent' }} aria-hidden="true">{summary}</span> : summary}</p>
        <div className="hc-search" style={{ maxWidth: 440 }}>
          <Icon kind="search" />
          <input
            className="hc-input"
            type="search"
            placeholder={t('Find a category', '查找分类')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label={t('Find a category', '查找分类')}
          />
        </div>
      </section>

      {loading ? (
        <section className="pl-sec"><SkTiles n={12} big /></section>
      ) : (
        <>
          <section className="pl-sec">
            <div className="pl-tiles">
              {list.slice(0, 18).map((g, i) => <Cartridge key={g.tag} g={g} large={i === 0 || i === 5} />)}
            </div>
          </section>

          {az.length > 0 && (
            <section className="pl-sec">
              <div className="pl-head">
                <h2 className="hc-display">{t('Every genre and tag', '全部类型与标签')}</h2>
              </div>
              <div className="hc-col" style={{ gap: 28 }}>
                {az.map(([k, gs]) => (
                  <div key={k} className="hc-col" style={{ gap: 12 }}>
                    <h3 className="hc-h4">{tagGroupName(k)}</h3>
                    <div className="hc-row wrap" style={{ gap: 8 }}>
                      {gs.map((g) => (
                        <Chip key={g.tag} to={`/c/${encodeURIComponent(g.tag)}`} dotColor={keyColorFor(g.tag).hex}>
                          #{genreName(g.tag)} <small style={{ opacity: 0.65 }}>{num(g.n)}</small>
                        </Chip>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
          {!list.length && <p className="hc-mute">{t('No category by that name.', '没有这个分类。')}</p>}
        </>
      )}
    </>
  );
}

interface CatInfo {
  tag: string; games: number; free: number; new_week: number; playing: number;
  related: { tag: string; n: number; covers?: string[] }[];
}

export function Category({ tag, pending }: { tag: string; pending?: boolean }) {
  const { data, loading } = useData<CatInfo>(pending ? null : `/categories/${encodeURIComponent(tag)}`);
  const [top, setTop] = useState<GameCard[] | null>(null), [fresh, setFresh] = useState<GameCard[] | null>(null);
  const name = genreName(tag);
  const kc = keyColorFor(tag);

  useEffect(() => { setDocumentKeyColor(kc); }, [kc]);

  useEffect(() => {
    if (pending) return;
    const e = encodeURIComponent(tag);
    api<{ games: GameCard[] }>(`/games?tag=${e}&sort=top&rating=3&limit=12&facets=0`).then((r) => setTop(r.games), () => setTop([]));
    api<{ games: GameCard[] }>(`/games?tag=${e}&sort=new&limit=12&facets=0`).then((r) => setFresh(r.games), () => setFresh([]));
  }, [tag, pending]);

  const pick = top?.[0] || fresh?.[0];

  return (
    <>
      <section className="pl-prof is-cat" style={keyStyle(tag)}>
        <div>
          <span className="hc-badge" style={{ background: 'rgb(0 0 0 / .18)', color: 'inherit', marginBottom: 12 }}>
            <Link to="/categories">{t('Category', '分类')}</Link>
          </span>
          <h1 className="hc-display" style={wordFit(name)}>{name}</h1>
          {(pending || loading) && !data ? <p><SkT w={200} /></p> : data && (
            <p>
              {t('{n} games', '{n} 款游戏', { n: num(data.games) })}
              {data.free > 0 ? ` · ${t('{n} free', '{n} 款免费', { n: num(data.free) })}` : ''}
              {data.playing > 0 ? ` · ${t('{n} playing now', '{n} 人在玩', { n: num(data.playing) })}` : ''}
            </p>
          )}
          {!!data?.related.length && (
            <div className="hc-row wrap" style={{ marginTop: 20, gap: 8 }}>
              {data.related.slice(0, 8).map((r) => (
                <Link
                  key={r.tag}
                  to={`/c/${encodeURIComponent(tag)}?tag=${encodeURIComponent(r.tag)}`}
                  className="hc-badge"
                  style={{ background: 'rgb(0 0 0 / .18)', color: 'inherit', height: 34, padding: '0 14px' }}
                >
                  #{genreName(r.tag)} · {num(r.n)}
                </Link>
              ))}
            </div>
          )}
        </div>
        {pick ? (
          <Button variant="onkey" size="lg" to={`/g/${pick.slug}`} icon={<Icon kind="play" />}>
            {t('Play a pick', '随机来一款')}
          </Button>
        ) : !top && !fresh && <SkBtn size="lg" w={170} />}
      </section>

      {top ? <PosterRail title={t('Top rated in {name}', '{name} 最爱', { name })} to={`/c/${encodeURIComponent(tag)}?sort=top`} games={top} /> : <SkPosterRail title={t('Top rated in {name}', '{name} 最爱', { name })} />}
      {fresh ? <Shelf title={t('New in {name}', '{name} 新上架', { name })} to={`/c/${encodeURIComponent(tag)}?sort=new`} games={fresh} /> : <SkShelf title={t('New in {name}', '{name} 新上架', { name })} />}

      <Catalogue
        pinned={tag}
        base={`/c/${encodeURIComponent(tag)}`}
        genres={data?.related}
        pending={pending}
        head={
          <div className="pl-head">
            <h2 className="hc-display">{t('Every {name} game', '全部{name}游戏', { name })}</h2>
          </div>
        }
      />
    </>
  );
}

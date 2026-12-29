// "Continue playing": Key Colour .pl-continue (hero card + side .pl-lrow stack with progress meters).
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { ago, api, CoverImg, Link, shown, num, playTime, t, useAct, type GameCard } from './lib';
import { Button, Icon, keyStyle } from './ui';
import { SectionHead } from './store';
import { SkBtn, SkT } from './ui/skeleton';

export interface ContinueInfo {
  first_played: number; last_played: number; sessions: number; seconds: number;
  saved_at: number | null;
  resume: { label: string; detail?: string; progress?: number; at: number } | null;
  owned: boolean;
}
export type ContinueGame = GameCard & { progress: ContinueInfo };

export function whereLeft(p: ContinueInfo) {
  if (p.resume) return p.resume.label;
  return p.saved_at ? t('Saved {time}', '{time}存档', { time: ago(p.saved_at) }) : t('Played {time}', '{time}玩过', { time: ago(p.last_played) });
}

/** One row in Continue playing / Library list. */
export function ContinueCard({ g: raw, onHide }: { g: ContinueGame; onHide?: (slug: string) => void; compact?: boolean }) {
  const g = shown(raw), p = g.progress, go = p.owned ? `/g/${g.slug}?play=1` : `/g/${g.slug}`, title = g.title;
  const pct = p.resume?.progress != null ? Math.round(p.resume.progress * 100) : null;
  return (
    <div className="pl-lrow" style={keyStyle(g.slug)}>
      <Link to={go} className="hc-thumb" style={keyStyle(g.slug)} aria-label={title}>
        {g.cover && <CoverImg g={g} src={g.cover} />}
      </Link>
      <div style={{ minWidth: 0 }}>
        <Link to={`/g/${g.slug}`}><b>{title}</b></Link>
        <small>{whereLeft(p)} · {playTime(p.seconds)}</small>
        {pct !== null && (
          <div className="hc-meter" aria-label={`${pct}%`}><i style={{ '--w': `${pct}%` } as CSSProperties} /></div>
        )}
      </div>
      <div className="hc-row" style={{ gap: 6 }}>
        <Button to={go} variant="key" size="sm" icon={<Icon kind="play" />}>
          {p.owned ? t('Continue', '继续') : t('View', '查看')}
        </Button>
        {onHide && (
          <button
            type="button"
            className="hc-btn hc-btn--sm hc-btn--icon hc-btn--ghost"
            onClick={() => onHide(g.slug)}
            aria-label={t('Remove {title} from Continue playing', '从“继续游玩”中移除 {title}', { title })}
            title={t('Remove from Continue playing', '从“继续游玩”中移除')}
          >
            <Icon kind="x" />
          </button>
        )}
      </div>
    </div>
  );
}

export function useHide(setGames: (f: (l: ContinueGame[]) => ContinueGame[]) => void, onDone?: () => void | Promise<void>) {
  const { act } = useAct();
  return useCallback((slug: string) => {
    setGames((l) => l.filter((g) => g.slug !== slug));
    void act('hide' + slug, async () => {
      await api(`/me/continue/${encodeURIComponent(slug)}`, { method: 'DELETE' });
      await onDone?.();
    }, t('Removed. It comes back when you play it again.', '已移除，再次游玩后会重新出现。'));
  }, [act, setGames, onDone]);
}

/** The store front's Continue section (.pl-continue: large main cover left + 2 side rows right). */
export function ContinueRow({ onEmpty }: { onEmpty?: () => void }) {
  const [games, setGames] = useState<ContinueGame[] | null>(null);
  useEffect(() => {
    let on = true;
    api<{ games: ContinueGame[] }>('/me/continue?limit=10')
      .then((r) => { if (on) { setGames(r.games); if (!r.games.length) onEmpty?.(); } }, () => { if (on) { setGames([]); onEmpty?.(); } });
    return () => { on = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const hide = useHide((f) => setGames((l) => f(l || [])));
  if (!games?.length) return null;

  const lead = shown(games[0]);
  const lp = lead.progress;
  const lpct = lp.resume?.progress != null ? Math.round(lp.resume.progress * 100) : null;
  const rest = games.slice(1, 3);
  const total = games.reduce((a, g) => a + g.progress.seconds, 0);

  return (
    <section className="pl-sec">
      <SectionHead
        title={t('Continue playing', '继续玩')}
        note={t('{n} games · {time} played', '{n} 款游戏 · 已玩 {time}', { n: num(games.length), time: playTime(total) })}
        to="/library"
        more={t('Library', '游戏库')}
      />
      <div className="pl-continue" style={!rest.length ? { gridTemplateColumns: '1fr' } : undefined}>
        <Link to={lp.owned ? `/g/${lead.slug}?play=1` : `/g/${lead.slug}`} className="main" style={keyStyle(lead.slug)}>
          {lead.cover && <CoverImg g={lead} src={lead.cover} />}
          <small>{whereLeft(lp)} · {playTime(lp.seconds)}</small>
          <h2 className="hc-display">{lead.title}</h2>
          {lpct !== null && <div className="hc-meter"><i style={{ '--w': `${lpct}%` } as CSSProperties} /></div>}
        </Link>
        {rest.length > 0 && (
          <div className="side">
            {rest.map((g) => <ContinueCard key={g.id} g={g} onHide={hide} />)}
          </div>
        )}
      </div>
    </section>
  );
}

export const ContinueCardSkeleton = () => (
  <div className="pl-lrow" aria-hidden="true">
    <span className="hc-thumb sk" />
    <div><b><SkT w={140} /></b><small><SkT w={100} /></small></div>
    <div className="hc-row wrap"><SkBtn size="sm" w={88} /></div>
  </div>
);

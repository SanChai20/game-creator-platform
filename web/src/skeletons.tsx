// Skeletons matching Key Colour Play layout classes so loading states match the live UI shape.
import type { ReactNode } from 'react';
import { t } from './lib';
import { Sk, SkBtn, Skeleton, SkLines, SkT } from './ui/skeleton';

const times = (n: number) => Array.from({ length: n }, (_, i) => i);

/** A game card in Key Colour .pl-card shape. */
export const SkGame = ({ withPrice = true }: { withPrice?: boolean } = {}) => (
  <div className="pl-card" aria-hidden="true">
    <span className="hc-cover sk" />
    <span className="t"><b style={{ width: '68%' }}><SkT w="100%" /></b>{withPrice && <span><SkT w={44} /></span>}</span>
    <span className="m"><SkT w={52} /><SkT w={74} /></span>
  </div>
);

/** A grid of game cards. */
export const SkGrid = ({ n = 12, className = 'pl-grid' }: { n?: number; className?: string }) => (
  <Skeleton className={className}>{times(n).map((i) => <SkGame key={i} />)}</Skeleton>
);

/** A section head in Key Colour .pl-head shape. */
export const SkSectionHead = ({ title, note = 0, all, nav }: { title?: ReactNode; note?: number; all?: ReactNode | true; nav?: boolean }) => (
  <div className="pl-head">
    <h2 className="hc-display">{title ?? <SkT w="min(240px, 42vw)" />}</h2>
    <span className="hc-spacer" />
    {nav && (
      <div className="pl-arrows" aria-hidden="true">
        <button type="button" className="hc-btn back" disabled tabIndex={-1}>‹</button>
        <button type="button" className="hc-btn" disabled tabIndex={-1}>›</button>
      </div>
    )}
    {all && <span className="hc-btn" aria-hidden="true">{all === true ? <SkT w={52} /> : all}</span>}
    {note > 0 && <p><SkLines lines={note} w="min(440px, 90%)" /></p>}
  </div>
);

/** A horizontal shelf in Key Colour .pl-sec + .pl-rail shape. */
export const SkShelf = ({ n = 6, bare, title, note = 0 }: { n?: number; bare?: boolean; title?: ReactNode; note?: number; rank?: boolean }) => {
  const body = (
    <section className="pl-sec">
      <SkSectionHead title={title} note={note} all={t('See all', '查看全部')} nav />
      <div className="pl-rail">{times(n).map((i) => <SkGame key={i} />)}</div>
    </section>
  );
  return bare ? body : <Skeleton>{body}</Skeleton>;
};

export const SkPosterRail = ({ title }: { title: ReactNode }) => (
  <Skeleton className="pl-sec">
    <SkSectionHead title={title} all={t('See all', '查看全部')} nav />
    <div className="pl-rail big">
      {times(4).map((i) => <div key={i} className="pl-poster sk" aria-hidden="true">
        <span className="row"><Sk kind="tag" w={82} h={36} /></span>
        <span className="row"><h3><SkT w="min(170px, 34vw)" /></h3><Sk kind="dot" w={56} h={56} /></span>
      </div>)}
    </div>
  </Skeleton>
);

/** Category tiles in Key Colour .pl-tiles shape. */
export const SkTiles = ({ n = 12, big }: { n?: number; big?: boolean }) => (
  <Skeleton className={'pl-tiles' + (!big && n % 6 === 0 ? ' is-even' : '')}>
    {times(n).map((i) => <SkTile key={i} large={big && (i === 0 || i === 5)} />)}
  </Skeleton>
);

export const SkTile = ({ large }: { large?: boolean }) => (
  <div className={'pl-tile sk' + (large ? ' lg' : '')} aria-hidden="true" style={{ background: 'var(--fill)' }} />
);

/** Instant search results. */
export const SkHits = ({ n = 3 }: { n?: number }) => (
  <Skeleton>
    {times(n).map((i) => (
      <div key={i} className="hc-row" style={{ padding: '10px 14px', gap: 14 }}>
        <Sk kind="art" style={{ width: 64, height: 40, borderRadius: 10 }} />
        <span style={{ flex: 1 }}><Sk kind="title" w={`${48 + i * 14}%`} h={14} /><Sk w="38%" style={{ marginTop: 7 }} /></span>
        <Sk kind="tag" w={46} />
      </div>
    ))}
  </Skeleton>
);

/** Home fanned card showcase skeleton. */
export const SkSpotlight = () => (
  <section className="pl-showcase is-sk" aria-hidden="true">
    <div className="pl-fan-stage">
      <div className="pl-fan-deck">
        <div className="pl-fan-sk-side l2" />
        <div className="pl-fan-sk-side r2" />
        <div className="pl-fan-sk-side l1" />
        <div className="pl-fan-sk-side r1" />
        <div className="pl-fan-sk-card is-front">
          <div className="pl-fan-media-wrap">
            <div className="pl-fan-media sk" />
          </div>
          <div className="pl-fan-body">
            <div className="pl-fan-meta"><Sk kind="tag" w={68} h={26} /><Sk kind="tag" w={48} h={26} /></div>
            <div className="pl-fan-title"><SkT w="min(260px, 70%)" /></div>
            <div className="pl-fan-foot">
              <p className="pl-fan-blurb"><SkT w="80%" /></p>
              <div className="pl-fan-acts"><SkBtn w={96} /><SkBtn w={118} /></div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div className="pl-fan-controls"><SkBtn size="sm" w={98} /></div>
  </section>
);

/** A single list row skeleton. */
export const SkGameRow = ({ actions, i = 0, wrapNote }: { actions?: ReactNode; i?: number; wrapNote?: boolean }) => (
  <div className="pl-lrow" aria-hidden="true">
    <span className="hc-thumb sk" />
    <div>
      <b><SkT w={`${40 + (i * 17) % 36}%`} /></b>
      <small><SkT w={120} />{wrapNote && <span className="pl-sk-row-note"><SkT w={84} /></span>}</small>
    </div>
    <div className="hc-row wrap">{actions || <b><SkT w={70} /></b>}</div>
  </div>
);

/** Tabbed rankings in Key Colour .pl-rank shape. */
export const SkTabbedLists = ({ title, tabs }: { title: ReactNode; tabs: ReactNode[]; more?: ReactNode }) => (
  <section className="pl-sec" aria-hidden="true">
    <div className="pl-head">
      <h2 className="hc-display">{title}</h2>
      <span className="hc-spacer" />
      <div className="hc-seg">{tabs.map((x, k) => <button key={k} type="button" disabled tabIndex={-1} aria-pressed={k === 0}>{x}</button>)}</div>
      <span className="hc-btn">{t('See all', '查看全部')}</span>
    </div>
    <div className="pl-rank">
      {times(6).map((i) => (
        <a key={i}>
          <span className="hc-thumb sk" />
          <span><b><SkT w={`${46 + (i * 13) % 34}%`} /></b><small><SkT w={110} /></small></span>
          <span className="d"><SkT w={38} /></span>
        </a>
      ))}
    </div>
  </section>
);

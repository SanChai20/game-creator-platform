// HearthCade 2027 · Key Colour shared component kit.
// Preserves every legacy export and class hook while delivering Key Colour borderless tone-step surfaces,
// big pill/12px actions, fixed segmented icon alignment, responsive non-overflowing code inputs, and ⌘K / `/` palette.
import { useCallback, useEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type KeyboardEvent as ReactKeyboardEvent, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { Link, api, coverProps, isPrivateHref, mergeRel, navigate, num, t, type GameCard } from '../lib';
import { CountUp } from './count';
import { Icon, type IconKind } from './icons';
import { keyStyle } from './keycolor';
import { currentSite } from '../site';
import { followLink } from '../handoff';

const cx = (...c: (string | false | null | undefined | 0)[]) => c.filter(Boolean).join(' ');

// ---- brand mark -------------------------------------------------------------------------------
/** HearthCade's circular mark, colored by the active site. */
export function BrandMark({ site: _site, label, brand, badge }: { site?: 'play' | 'creator' | 'admin'; label?: ReactNode; brand?: ReactNode; badge?: ReactNode }) {
  const text = label ?? brand;
  if (text !== undefined || badge !== undefined) {
    return (
      <span className="hc-mark">
        <i aria-hidden="true" />
        {text}
        {badge && <small>{badge}</small>}
      </span>
    );
  }
  return <i className="hc-mark-ico" aria-hidden="true" />;
}

// ---- actions ----------------------------------------------------------------------------------
export type ButtonVariant = 'primary' | 'secondary' | 'ink' | 'key' | 'onkey' | 'tint' | 'ghost' | 'danger' | 'danger-solid';
export type ButtonSize = 'sm' | 'md' | 'lg';
type ButtonOwn = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  iconOnly?: boolean;
  loading?: boolean;
  icon?: ReactNode;
  className?: string;
  children?: ReactNode;
};
const btnClass = ({ variant = 'secondary', size = 'md', block, iconOnly, loading, className }: ButtonOwn) => cx(
  'btn hc-btn',
  variant !== 'secondary' && `btn-${variant} hc-btn--${variant}`,
  variant === 'secondary' && 'btn-secondary',
  size !== 'md' && `btn-${size} hc-btn--${size}`,
  block && 'btn-block hc-btn--block',
  iconOnly && 'hc-btn--icon',
  loading && 'is-loading',
  className,
);

/** A button. Pass `to` for an in-app link or `href` for a plain link that looks like a button. */
export function Button({ variant, size, block, iconOnly, loading, icon, className, children, to, href, target, style, ...rest }: ButtonOwn & ButtonHTMLAttributes<HTMLButtonElement> & { to?: string; href?: string; target?: string }) {
  const cls = btnClass({ variant, size, block, iconOnly, loading, className }), inner = <>{icon}{children}</>;
  if (to) return <Link to={to} className={cls} style={style} onClick={rest.onClick as (() => void) | undefined}>{inner}</Link>;
  if (href) {
    let rel = target ? 'noreferrer' : undefined;
    if (isPrivateHref(href)) rel = mergeRel(rel, 'nofollow');
    return <a href={href} className={cls} style={style} target={target} rel={rel}>{inner}</a>;
  }
  return <button className={cls} style={style} aria-busy={loading || undefined} {...rest}>{inner}</button>;
}

/** The big round call to action that sits on a game's poster or hero stage. */
export function PlayButton({ buy, children, className, ...rest }: { buy?: boolean; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button className={cx('play-btn hc-btn hc-btn--lg', buy ? 'buy hc-btn--onkey' : 'hc-btn--onkey', className)} {...rest}>
      {!buy && <Icon kind="play" />}
      <span>{children}</span>
    </button>
  );
}

// ---- text -------------------------------------------------------------------------------------
export const Eyebrow = ({ children, tone, className }: { children: ReactNode; tone?: 'accent'; className?: string }) => (
  <span className={cx('eyebrow', tone === 'accent' && 'sig', className)}>{children}</span>
);

export type Tone = 'neutral' | 'good' | 'bad' | 'warn' | 'accent' | 'info' | 'solid' | 'key';
const toneClass = (tone?: Tone) => (tone === 'accent' ? 'sig hc-badge--accent' : tone && tone !== 'neutral' ? `${tone} hc-badge--${tone}` : '');

/** A small status label. `dot` adds the coloured dot in front; `solid` renders a solid ink pill.
 *  The creator site never shows the dot (owner's rule, 2026-12-12): its badges are colour and text only. */
export const Badge = ({ tone, solid, dot: wantDot = !solid, children, className, style }: { tone?: Tone; solid?: boolean; dot?: boolean; children: ReactNode; className?: string; style?: CSSProperties }) => {
  const dot = wantDot && currentSite() !== 'creator';
  return <span className={cx('badge hc-badge', toneClass(solid && !tone ? 'solid' : tone), solid && 'solid hc-badge--solid', !dot && 'plain', className)} style={style}>
    {dot && <i aria-hidden="true" />}
    {children}
  </span>;
};

/** Measures a text block and writes its height to `--text-h` on the text's parent row, so a picture beside it
 *  (`.match-h > .hc-thumb`, see app.css) is exactly as tall as the title and description, whatever their length. */
export function useTextHeight<T extends HTMLElement>() {
  const ro = useRef<ResizeObserver | null>(null);
  return useCallback((el: T | null) => {
    ro.current?.disconnect(); ro.current = null;
    const row = el?.parentElement;
    if (!el || !row) return;
    const set = () => row.style.setProperty('--text-h', `${Math.round(el.getBoundingClientRect().height)}px`);
    set();
    if (typeof ResizeObserver === 'function') { ro.current = new ResizeObserver(set); ro.current.observe(el); }
  }, []);
}

export function StatusBadge({ status }: { status: string }) {
  const map: Record<string, [Tone, string]> = {
    live: ['good', t('Live', '已上线')], draft: ['neutral', t('Draft', '草稿')], offline: ['warn', t('Offline', '已下线')], removed: ['bad', t('Removed', '已移除')],
    verified: ['good', t('Verified', '已验证')], failed: ['bad', t('Failed', '未通过')], queued: ['info', t('Queued', '排队中')], deploying: ['info', t('Deploying', '部署中')], verifying: ['info', t('Verifying', '验证中')],
    paid: ['good', t('Paid', '已支付')], pending: ['warn', t('Pending', '处理中')], rejected: ['bad', t('Rejected', '已拒绝')], refunded: ['neutral', t('Refunded', '已退款')],
    active: ['good', t('Active', '正常')], suspended: ['bad', t('Suspended', '已停用')], disputed: ['bad', t('Disputed', '有争议')], dispute_won: ['good', t('Paid', '已支付')], dispute_lost: ['bad', t('Dispute lost', '争议败诉')], closed: ['neutral', t('Closed', '已关闭')],
    approved: ['good', t('Approved', '已批准')], denied: ['bad', t('Denied', '已拒绝')], withdrawn: ['neutral', t('Withdrawn', '已撤回')],
  };
  const [tone, label] = map[status] || ['neutral', status];
  return <Badge tone={tone}>{label}</Badge>;
}

// ---- layout -----------------------------------------------------------------------------------
/** The trail above a page title. The last item is the current page and is not a link. */
export function Crumbs({ items }: { items: ({ to: string; label: ReactNode } | ReactNode)[] }) {
  return (
    <nav className="crumbs ap-crumbs" aria-label={t('Breadcrumb', '导航路径')}>
      {items.map((it, i) => (
        <span key={i} className="row s">
          {i > 0 && <span className="sep" aria-hidden="true">/</span>}
          {it && typeof it === 'object' && 'to' in (it as object)
            ? <Link to={(it as { to: string }).to}>{(it as { label: ReactNode }).label}</Link>
            : <b>{it as ReactNode}</b>}
        </span>
      ))}
    </nav>
  );
}

/** The top of a page: a breadcrumb (or eyebrow), the title, an optional line under it, actions on the right. */
export function PageHeader({ eyebrow, back, title, sub, actions, badge }: { eyebrow?: ReactNode; back?: { to: string; label: string }; title: ReactNode; sub?: ReactNode; actions?: ReactNode; badge?: ReactNode }) {
  return (
    <header className="page-h ap-head">
      <div className="stack s grow">
        {back ? <Crumbs items={[{ to: back.to, label: back.label }, ...(eyebrow ? [eyebrow] : [])]} /> : eyebrow && <Eyebrow tone="accent">{eyebrow}</Eyebrow>}
        <div className="row wrapx"><h1>{title}</h1>{badge}</div>
        {sub && <p className="mute page-sub">{sub}</p>}
      </div>
      {actions && <div className="row wrapx page-actions">{actions}</div>}
    </header>
  );
}

/** A titled block of a page. */
export function Section({ title, sub, actions, children, id, className }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; children: ReactNode; id?: string; className?: string }) {
  return (
    <section className={cx('stack l', className)} id={id}>
      <div className="section-h"><div className="grow"><h2>{title}</h2>{sub && <p>{sub}</p>}</div>{actions && <div className="right row">{actions}</div>}</div>
      {children}
    </section>
  );
}

/** A surface. With `title` it gets a header row; `pad` pads the body (leave it off for lists and tables that run edge to edge). */
export function Card({ title, aside, actions, pad, children, className, style, tone }: { title?: ReactNode; aside?: ReactNode; actions?: ReactNode; pad?: boolean; children?: ReactNode; className?: string; style?: CSSProperties; tone?: 'accent' }) {
  return (
    <div className={cx('card hc-surface', tone === 'accent' && 'card-accent', className)} style={style}>
      {(title || actions || aside) && <header>{title && <h3>{title}</h3>}{aside && <span className="card-aside">{aside}</span>}{actions && <div className="row right">{actions}</div>}</header>}
      {pad ? <div className="pad stack">{children}</div> : children}
    </div>
  );
}

/** A row in a card list: thumbnail or icon, title and meta, and a tail on the right. A link when `to` is given. */
export function ListRow({ to, media, title, meta, tail, className }: { to?: string; media?: ReactNode; title: ReactNode; meta?: ReactNode; tail?: ReactNode; className?: string }) {
  const body = <>{media}<div className="list-main"><div className="row list-title">{title}</div>{meta && <div className="list-meta">{meta}</div>}</div>{tail && <div className="list-tail">{tail}</div>}</>;
  const cls = cx('list-row', !media && 'no-media', className);
  return to ? <Link to={to} className={cls + ' is-link'}>{body}</Link> : <div className={cls}>{body}</div>;
}

// ---- data -------------------------------------------------------------------------------------
/** A figure that is nothing yet: 0, $0.00, 0 h. It is never shown in the accent colour, which reads as an alarm. */
const isZero = (v: ReactNode) => (typeof v === 'number' ? v === 0 : typeof v === 'string' && /\d/.test(v) && !/[1-9]/.test(v));
export function Stat({ label, value, sub, tone: wanted, to }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: 'accent'; to?: string }) {
  const tone = isZero(value) ? undefined : wanted;
  const body = <><span className="stat-l k">{label}</span><b className="stat-v v"><CountUp value={value} /></b>{sub && <small className="d">{sub}</small>}</>;
  return to ? <Link to={to} className={cx('stat hc-stat', 'is-link', tone && 'stat-accent')}>{body}</Link> : <div className={cx('stat hc-stat', tone && 'stat-accent')}>{body}</div>;
}
export const StatGrid = ({ children, className }: { children: ReactNode; className?: string }) => <div className={cx('stats ap-stats', className)}>{children}</div>;

/** Label and value pairs. */
export const KeyValue = ({ items }: { items: ([ReactNode, ReactNode] | [ReactNode, ReactNode, string] | false | null | undefined)[] }) => (
  <dl className="kv">{items.filter(Boolean).map((it, i) => { const [k, v, cls] = it as [ReactNode, ReactNode, string?]; return <div key={i}><dt>{k}</dt><dd className={cls}>{v}</dd></div>; })}</dl>
);

/** A table that scrolls sideways when it is wider than its box. Use className="n" on numeric cells. */
export function Table({ children, className, stickyEnd, dense }: { children: ReactNode; className?: string; stickyEnd?: boolean; dense?: boolean }) {
  const box = useRef<HTMLDivElement>(null), [more, setMore] = useState({ l: false, r: false });
  useEffect(() => {
    const el = box.current; if (!el) return;
    const check = () => { const l = el.scrollLeft > 1, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1; setMore((m) => (m.l === l && m.r === r ? m : { l, r })); };
    check(); el.addEventListener('scroll', check, { passive: true });
    const ro = new ResizeObserver(check); ro.observe(el); if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => { el.removeEventListener('scroll', check); ro.disconnect(); };
  }, []);
  return (
    <div ref={box} tabIndex={more.l || more.r ? 0 : undefined} className={cx('tbl-wrap hc-table-wrap', stickyEnd && 'sticky-end', dense && 'dense', more.l && 'more-l', more.r && 'more-r', className)}>
      <table className="tbl hc-table">{children}</table>
    </div>
  );
}

export type RowAction = { label: ReactNode; onClick: () => void; danger?: boolean } | false | null | undefined;
/** A row's actions behind one compact button, portaled to <body> so overflow-x tables never clip it. */
export function RowMenu({ actions, disabled, label, icon, className }: { actions: RowAction[]; disabled?: boolean; label?: string; icon?: boolean; className?: string }) {
  const items = actions.filter(Boolean) as Exclude<RowAction, false | null | undefined>[];
  const [pos, setPos] = useState<{ top: number; right: number; up: boolean } | null>(null);
  const btn = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const close = (refocus?: boolean) => { setPos(null); if (refocus) btn.current?.focus(); };
  const open = () => {
    const r = btn.current!.getBoundingClientRect(), up = r.bottom + 44 * items.length + 24 > innerHeight && r.top > innerHeight / 2;
    setPos({ top: up ? r.top - 6 : r.bottom + 6, right: Math.max(8, document.documentElement.clientWidth - r.right), up });
  };
  useEffect(() => {
    if (!pos) return;
    (list.current?.querySelector('button') as HTMLButtonElement | null)?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close(); };
    const shut = (e: Event) => { if (!list.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); close(true); } };
    document.addEventListener('mousedown', away); document.addEventListener('touchstart', away); addEventListener('scroll', shut, true); addEventListener('resize', shut); addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('touchstart', away); removeEventListener('scroll', shut, true); removeEventListener('resize', shut); removeEventListener('keydown', key); };
  }, [pos]);
  const move = (e: ReactKeyboardEvent) => {
    const all = [...(list.current?.querySelectorAll('button') || [])] as HTMLButtonElement[], i = all.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === 'ArrowDown' ? (i + 1) % all.length : e.key === 'ArrowUp' ? (i - 1 + all.length) % all.length : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : -1;
    if (to >= 0) { e.preventDefault(); all[to].focus(); } else if (e.key === 'Tab') close();
  };
  if (!items.length) return null;
  return <>
    <button ref={btn} type="button" className={cx('btn hc-btn btn-secondary btn-sm hc-btn--sm row-menu-btn', icon && 'hc-btn--icon', pos && 'on', className)} disabled={disabled} aria-haspopup="menu" aria-expanded={!!pos} aria-label={label || (icon ? t('Actions', '操作') : undefined)} onClick={() => (pos ? close() : open())}>
      {icon ? <Icon kind="more" /> : <>{t('Actions', '操作')}<span className="row-menu-caret" aria-hidden="true" /></>}
    </button>
    {pos && createPortal(<div ref={list} className="pop row-menu hc-menu-portal" role="menu" onKeyDown={move} style={{ position: 'fixed', right: pos.right, ...(pos.up ? { top: 'auto', bottom: innerHeight - pos.top } : { top: pos.top }) }}>
      {items.map((a, i) => <button key={i} type="button" role="menuitem" className={a.danger ? 'bad danger' : undefined} onClick={() => { close(true); a.onClick(); }}>{a.label}</button>)}
    </div>, document.fullscreenElement || document.body)}
  </>;
}

/** A bar per value, newest on the right, with horizontal hairline guides, tooltip on hover, and date axis labels. */
export function Bars({ data, tip, height }: { data: { label: string; value: number }[]; tip: (d: { label: string; value: number }) => string; height?: number }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  const mid = data.length >= 7 ? data[Math.floor(data.length / 2)] : null;
  return (
    <div className="bars-wrap">
      <div className="bars" style={height ? { height } : undefined} role="img" aria-label={data.length ? `${tip(data[0])} … ${tip(data[data.length - 1])}` : ''}>
        <span className="bars-grid" aria-hidden="true" />
        {data.map((d) => <div key={d.label} data-tip={tip(d)} className={d.value ? '' : 'zero'} style={{ height: `${Math.max(3, (d.value / max) * 100)}%` }} />)}
      </div>
      {data.length >= 2 && (
        <div className="bars-axis" aria-hidden="true">
          <span>{data[0].label}</span>
          {mid && <span>{mid.label}</span>}
          <span>{data[data.length - 1].label}</span>
        </div>
      )}
    </div>
  );
}

/** Horizontal bars for parts of a whole (devices, browsers, session lengths): name, bar and value on one line. */
export function Share({ items }: { items: { name: ReactNode; value: number; note?: ReactNode }[] }) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return <div className="share">{items.map((i, k) => <div className="share-row" key={k}><span className="clip">{i.name}</span><div className="share-bar hc-meter"><i style={{ width: `${Math.max(i.value ? 2 : 0, (i.value / max) * 100)}%` }} /></div><span className="num">{i.note ?? i.value}</span></div>)}</div>;
}

/** A chart with its title and the headline number. */
export function ChartBlock({ label, value, children }: { label: ReactNode; value?: ReactNode; children: ReactNode }) {
  return <div className="chart-block"><div className="row"><Eyebrow>{label}</Eyebrow>{value != null && <b className="right num chart-v">{value}</b>}</div>{children}</div>;
}

/** Pass/fail line used by verification reports and system health. */
export function CheckRow({ ok, title, detail, hint }: { ok: boolean; title: ReactNode; detail?: ReactNode; hint?: ReactNode }) {
  return <div className="check"><i className={ok ? 'ok' : 'no'} aria-label={ok ? 'ok' : 'failed'}>{ok ? '✓' : '×'}</i><div><b>{title}</b>{detail && <div className="mute fs-sm">{detail}</div>}{hint && <div className="sig fs-sm" style={{ marginTop: 4 }}>{hint}</div>}</div></div>;
}

// ---- feedback ---------------------------------------------------------------------------------
export function Notice({ tone = 'accent', title, children, actions, role, className, style }: { tone?: 'accent' | 'bad' | 'good' | 'info' | 'warn'; title?: ReactNode; children?: ReactNode; actions?: ReactNode; role?: string; className?: string; style?: CSSProperties }) {
  const glyph = tone === 'good' ? '✓' : tone === 'bad' || tone === 'warn' ? '!' : 'i';
  const hcTone = tone === 'accent' ? '' : `hc-notice--${tone}`;
  return (
    <div className={cx('notice hc-notice', tone !== 'accent' && tone, hcTone, className)} style={style} role={role}>
      <span className="ic" aria-hidden="true">{glyph}</span>
      <div className="grow">{title && <b className="notice-t">{title}</b>}{children && <div className={title ? 'mute' : ''}>{children}</div>}</div>
      {actions && <div className="row wrapx notice-a">{actions}</div>}
    </div>
  );
}

export function EmptyState({ title, children, action, compact, icon }: { title: ReactNode; children?: ReactNode; action?: ReactNode; compact?: boolean; icon?: IconKind | ReactNode }) {
  return (
    <div className={cx('empty hc-empty', compact && 'compact')}>
      <div className="empty-ico art" aria-hidden="true">{typeof icon === 'string' ? <Icon kind={icon as IconKind} /> : (icon ?? <Icon kind="spark" />)}</div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action && <div className="empty-a">{action}</div>}
    </div>
  );
}

/** Whether a folded part is open: starts at `initial`, and opens when the address names `id` (`#languages`). */
export function useAnchorOpen(id: string | undefined, initial: boolean) {
  const [open, setOpen] = useState(initial);
  useEffect(() => { setOpen(initial); }, [initial]);
  useEffect(() => {
    if (!id) return;
    const check = () => { if (location.hash === '#' + id) setOpen(true); };
    check(); addEventListener('hashchange', check); return () => removeEventListener('hashchange', check);
  }, [id]);
  return [open, setOpen] as const;
}

/** The line under a section's heading that shows or hides its detail: a summary ("10 checks, all passed") and a chevron. */
export function MoreToggle({ open, onToggle, summary, controls }: { open: boolean; onToggle: () => void; summary: ReactNode; controls?: string }) {
  return (
    <button type="button" className={cx('hc-more', open && 'open')} aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      <span className="hc-more-s">{summary}</span>
      <span className="hc-more-a">{open ? t('Hide', '收起') : t('Show all', '展开')}</span>
      <span className="hc-fold-chev" aria-hidden="true" />
    </button>
  );
}

/** A section that folds to one summary line (a heading, a short summary, a chevron) and opens on demand: for long,
 *  rarely needed detail. `open` is where it starts; it also opens when the address names its `id` (`#languages`). */
export function Fold({ id, title, summary, open: initial = false, className, children }: { id?: string; title: ReactNode; summary?: ReactNode; open?: boolean; className?: string; children: ReactNode }) {
  const [open, setOpen] = useAnchorOpen(id, initial);
  const body = useRef('fold-' + Math.random().toString(36).slice(2, 9)).current;
  return (
    <section id={id} className={cx('hc-fold', open && 'open', className)}>
      <button type="button" className="hc-fold-head" aria-expanded={open} aria-controls={body} onClick={() => setOpen(!open)}>
        <span className="hc-fold-t">{title}</span>
        {summary != null && <span className="hc-fold-s">{summary}</span>}
        <span className="hc-fold-chev" aria-hidden="true" />
      </button>
      {open && <div className="hc-fold-body" id={body}>{children}</div>}
    </section>
  );
}

export const Spinner = () => <div className="spinner" role="status" aria-label={t('Loading', '加载中')} />;

/** A dialog over the page. `game`: holds a running game with no blur/transform/GPU churn. */
export function Modal({ children, onClose, wide, game, title, footer }: { children: ReactNode; onClose: () => void; wide?: boolean; game?: boolean; title?: ReactNode; footer?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (game) return; const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, [onClose, game]);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null, html = document.documentElement, was = html.style.overflow;
    html.style.overflow = 'hidden'; box.current?.focus({ preventScroll: true });
    if (game) html.classList.add('game-open');
    return () => { html.style.overflow = was; if (game) html.classList.remove('game-open'); back?.focus?.({ preventScroll: true }); };
  }, [game]);
  return createPortal(
    <div className={game ? 'modal modal-game' : 'modal'} onMouseDown={(e) => { if (!game && e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" tabIndex={-1} ref={box} className={wide ? 'wide' : ''}>
        {title && (
          <header className="hc-row" style={{ marginBottom: 16 }}>
            <h3 className="hc-h3" style={{ flex: 1 }}>{title}</h3>
            <button type="button" className="hc-btn hc-btn--sm hc-btn--icon hc-btn--ghost" onClick={onClose} aria-label={t('Close', '关闭')}><Icon kind="x" /></button>
          </header>
        )}
        {children}
        {footer && <footer className="hc-row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

/** Right-side slide-over sheet used for filters and detail panels, with accessible dialog semantics and focus trapping. */
export function DrawerSheet({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode }) {
  const sheetRef = useRef<HTMLElement>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  const titleId = useRef('sheet-title-' + Math.random().toString(36).slice(2, 9)).current;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    if (!open) {
      el.setAttribute('inert', '');
      return;
    }
    el.removeAttribute('inert');
    prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusables = () =>
      Array.from(el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter((node) => !node.hasAttribute('disabled') && node.getAttribute('aria-hidden') !== 'true');
    const raf = requestAnimationFrame(() => {
      const list = focusables();
      (list[0] || el).focus({ preventScroll: true });
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onCloseRef.current(); return; }
      if (e.key !== 'Tab') return;
      const list = focusables();
      if (!list.length) { e.preventDefault(); el.focus(); return; }
      const first = list[0], last = list[list.length - 1], cur = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!cur || cur === first || !el.contains(cur)) { e.preventDefault(); last.focus(); }
      } else {
        if (!cur || cur === last || !el.contains(cur)) { e.preventDefault(); first.focus(); }
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (target && !el.contains(target)) {
        const list = focusables();
        (list[0] || el).focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
      el.setAttribute('inert', '');
      const back = prevFocus.current;
      prevFocus.current = null;
      if (back && back.isConnected) back.focus({ preventScroll: true });
    };
  }, [open]);

  return createPortal(
    <>
      <div className={cx('hc-scrim', open && 'open')} onClick={onClose} aria-hidden="true" />
      <aside ref={sheetRef} className={cx('hc-sheet', open && 'open')} role="dialog" aria-modal={open ? 'true' : undefined} aria-labelledby={titleId} aria-hidden={!open} tabIndex={-1}>
        <div className="hc-sheet-head">
          <h3 id={titleId} className="hc-h3" style={{ flex: 1 }}>{title}</h3>
          <button type="button" className="hc-btn hc-btn--sm hc-btn--icon hc-btn--ghost" onClick={onClose} aria-label={t('Close', '关闭')}>
            <Icon kind="x" />
          </button>
        </div>
        <div className="hc-sheet-body">{children}</div>
        {footer && <div className="hc-sheet-foot">{footer}</div>}
      </aside>
    </>,
    document.body,
  );
}

export function Code({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1400); }); };
  return <div className="code ink"><button className={cx('btn hc-btn btn-secondary btn-sm hc-btn--sm copy', done && 'done')} onClick={copy}>{done ? t('Copied', '已复制') : t('Copy', '复制')}</button><span>{text}</span></div>;
}

// ---- forms ------------------------------------------------------------------------------------
export function Help({ text, label }: { text: ReactNode; label?: string }) {
  const btn = useRef<HTMLSpanElement>(null), tip = useRef<HTMLSpanElement>(null), id = useRef('help-' + Math.random().toString(36).slice(2, 9)).current;
  const [hover, setHover] = useState(false), [focus, setFocus] = useState(false), [pinned, setPinned] = useState(false);
  const open = hover || focus || pinned;
  const [pos, setPos] = useState<{ left: number; top: number; below: boolean } | null>(null);
  useEffect(() => {
    if (!open) { setPos(null); return; }
    const place = () => {
      const b = btn.current?.getBoundingClientRect(), w = Math.min(280, innerWidth - 24), h = tip.current?.offsetHeight || 60;
      if (!b) return;
      const left = Math.max(12, Math.min(innerWidth - w - 12, b.left + b.width / 2 - w / 2)), below = b.top - h - 10 < 8;
      setPos({ left, top: below ? b.bottom + 8 : b.top - h - 8, below });
    };
    place(); const r = requestAnimationFrame(place);
    addEventListener('scroll', place, true); addEventListener('resize', place);
    return () => { cancelAnimationFrame(r); removeEventListener('scroll', place, true); removeEventListener('resize', place); };
  }, [open]);
  useEffect(() => {
    if (!pinned) return;
    const away = (e: Event) => { if (!btn.current?.contains(e.target as Node) && !tip.current?.contains(e.target as Node)) setPinned(false); };
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setPinned(false); };
    addEventListener('pointerdown', away); addEventListener('keydown', esc);
    return () => { removeEventListener('pointerdown', away); removeEventListener('keydown', esc); };
  }, [pinned]);
  return (
    <>
      <span ref={btn} role="button" tabIndex={0} className={cx('help-q', open && 'on')} aria-label={label || t('What is this?', '这是什么？')} aria-describedby={open ? id : undefined} aria-expanded={pinned}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setPinned(!pinned); }}
        onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
        onKeyDown={(e) => { if (e.key === 'Escape') { setPinned(false); setFocus(false); } else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setPinned(!pinned); } }}>?</span>
      {open && createPortal(<span ref={tip} id={id} role="tooltip" className={cx('help-tip', pos?.below && 'below')} style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width: Math.min(280, innerWidth - 24) }}>{text}</span>, document.body)}
    </>
  );
}
export const Label = ({ children, help }: { children: ReactNode; help?: ReactNode }) => <span className="help-label">{children}{help && <Help text={help} />}</span>;
export const Field = ({ label, hint, help, error, children }: { label: ReactNode; hint?: ReactNode; help?: ReactNode; error?: ReactNode; children: ReactNode }) => (
  <label className={cx('field hc-field', Boolean(error) && 'is-error')}>
    <span className="help-label hc-label">{label}{help && <Help text={help} />}</span>
    {children}
    {hint && <small className="field-hint hc-help">{hint}</small>}
    {error && <span className="hc-err">{error}</span>}
  </label>
);
export const Input = ({ className, mono, ...p }: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean }) => <input className={cx('input hc-input', mono && 'mono hc-code', className)} {...p} />;
export const Select = ({ className, ...p }: SelectHTMLAttributes<HTMLSelectElement>) => <select className={cx('input hc-select', className)} {...p} />;

/** Accessible pill dropdown with keyboard navigation. */
export function PillSelect<T extends string>({ value, options, onChange, label, className }: {
  value: T; options: [T, ReactNode][]; onChange: (v: T) => void; label?: string; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const cur = options.find(([k]) => k === value)?.[1] ?? options[0]?.[1] ?? value;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const move = (e: ReactKeyboardEvent) => {
    const btns = [...(popRef.current?.querySelectorAll('button') || [])] as HTMLButtonElement[];
    if (!btns.length) return;
    const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? (idx + 1) % btns.length : e.key === 'ArrowUp' ? (idx - 1 + btns.length) % btns.length : -1;
    if (next >= 0) { e.preventDefault(); btns[next].focus(); }
  };
  return (
    <div className={cx('pill-sel', className)} ref={wrapRef}>
      <button type="button" className={cx('pill-sel-btn', open && 'open')} aria-haspopup="listbox" aria-expanded={open} aria-label={label} onClick={() => setOpen((o) => !o)}>
        <span>{cur}</span><i className="pill-sel-caret" aria-hidden="true" />
      </button>
      {open && (
        <div ref={popRef} className="pop surface-float pill-sel-pop" role="listbox" aria-label={label} onKeyDown={move}>
          {options.map(([k, l]) => (
            <button key={k} type="button" role="option" aria-selected={k === value} className={k === value ? 'on' : undefined} onClick={() => { setOpen(false); if (k !== value) onChange(k); }}>
              <span>{l}</span>{k === value && <span className="pill-sel-chk" aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
export const Textarea = ({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea className={cx('input hc-textarea', className)} {...p} />;
export const Switch = (p: InputHTMLAttributes<HTMLInputElement>) => <input type="checkbox" className="switch" {...p} />;
/* A toggle flips only when the switch itself is clicked or tapped (sanchai, 2026-12-13: whole-row clicks caused
   accidental changes). Rows keep wrapping a switch in a <label> so it is still the switch's accessible name, but a click
   on the label's text is cancelled here, which stops the browser forwarding it to the switch. Keyboard (Space) on the
   focused switch is untouched. Covers `Switch` (.switch) and the `.hc-switch` pill, whose visible toggle is .hc-track. */
export function switchOnlyClick(e: MouseEvent) {
  const target = e.target as Element | null;
  const label = target?.closest?.('label') as HTMLLabelElement | null;
  const control = label?.control;
  if (!control || !control.matches('input.switch, .hc-switch input')) return;
  if (target === control || target?.closest('.hc-track')) return;
  if (target?.closest('a, button, input, select, textarea, [role="button"]')) return;
  e.preventDefault();
}
if (typeof document !== 'undefined') document.addEventListener('click', switchOnlyClick, true);
/** A search box with its icon. */
export const SearchInput = ({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) => (
  <label className={cx('search hc-search', className)}>
    <Icon kind="search" />
    <input className="input hc-input" type="search" {...p} />
  </label>
);

/** Responsive segmented code input (e.g. 8-char XXXX-XXXX device code) — never overflows its container. */
export function CodeInput({
  value,
  onChange,
  length = 8,
  group = 4,
  error,
  autoFocus,
  disabled,
  pattern = /[^A-Za-z0-9]/g,
  ariaLabel,
}: {
  value: string;
  onChange: (clean: string) => void;
  length?: number;
  group?: number;
  error?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  pattern?: RegExp;
  ariaLabel?: string;
}) {
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const clean = value.replace(pattern, '').toUpperCase().slice(0, length);
  const chars = Array.from({ length }, (_, i) => clean[i] || '');

  const commit = (nextChars: string[], focusIdx?: number) => {
    onChange(nextChars.join('').replace(pattern, '').toUpperCase().slice(0, length));
    if (focusIdx !== undefined && focusIdx >= 0 && focusIdx < length) {
      requestAnimationFrame(() => refs.current[focusIdx]?.focus());
    }
  };

  const onSlotChange = (i: number, raw: string) => {
    const cleaned = raw.replace(pattern, '').toUpperCase();
    if (!cleaned) {
      const next = [...chars];
      next[i] = '';
      commit(next);
      return;
    }
    const next = [...chars];
    let p = i;
    for (const ch of cleaned) {
      if (p >= length) break;
      next[p++] = ch;
    }
    commit(next, Math.min(length - 1, p));
  };

  const onSlotKeyDown = (i: number, e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (chars[i]) {
        const next = [...chars];
        next[i] = '';
        commit(next);
      } else if (i > 0) {
        e.preventDefault();
        const next = [...chars];
        next[i - 1] = '';
        commit(next, i - 1);
      }
    } else if (e.key === 'ArrowLeft' && i > 0) {
      e.preventDefault();
      refs.current[i - 1]?.focus();
    } else if (e.key === 'ArrowRight' && i < length - 1) {
      e.preventDefault();
      refs.current[i + 1]?.focus();
    }
  };

  const onSlotPaste = (i: number, e: ReactClipboardEvent<HTMLInputElement>) => {
    const txt = e.clipboardData?.getData('text') || '';
    const cleaned = txt.replace(pattern, '').toUpperCase();
    if (!cleaned) return;
    e.preventDefault();
    const start = cleaned.length >= length ? 0 : i;
    const next = [...chars];
    let p = start;
    for (const ch of cleaned) {
      if (p >= length) break;
      next[p++] = ch;
    }
    commit(next, Math.min(length - 1, p));
  };

  return (
    <div className={cx('pl-code', error && 'is-error')} role="group" aria-label={ariaLabel || t('Code', '代码')}>
      {chars.map((ch, i) => (
        <span key={i} className="pl-code-slot">
          {i > 0 && group > 0 && i % group === 0 && <span className="dash" aria-hidden="true" />}
          <input
            ref={(el) => { refs.current[i] = el; }}
            value={ch}
            maxLength={length}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            autoFocus={autoFocus && i === 0}
            disabled={disabled}
            aria-label={t('Character {n}', '第 {n} 位', { n: i + 1 })}
            onChange={(e) => onSlotChange(i, e.target.value)}
            onKeyDown={(e) => onSlotKeyDown(i, e)}
            onPaste={(e) => onSlotPaste(i, e)}
            onFocus={(e) => e.currentTarget.select()}
          />
        </span>
      ))}
    </div>
  );
}

/** A row of mutually exclusive options (fixed inline-flex icon alignment). */
/** Options are [value, label] or [value, label, why it can't be picked]: a third entry shows the option greyed out, so
 *  rows of segmented controls keep the same columns even where a level does not apply. */
export function Segmented<T extends string>({ options, value, onChange, wrap, label, className }: { options: ([T, ReactNode] | [T, ReactNode, string])[]; value: T; onChange: (v: T) => void; wrap?: boolean; label?: string; className?: string }) {
  return (
    <div className={cx('seg hc-seg', wrap && 'wrapx', className)} role="tablist" aria-label={label}>
      {options.map(([k, l, off]) => (
        <button key={k} type="button" role="tab" aria-selected={value === k} aria-pressed={value === k} className={value === k ? 'on' : ''} disabled={off !== undefined} title={off || undefined} onClick={() => onChange(k)}>
          {l}
        </button>
      ))}
    </div>
  );
}

/** Page-level navigation between sibling views (console tabs, admin tabs). */
export function Tabs({ items, active, className }: { items: { key: string; to: string; label: ReactNode }[]; active: string; className?: string }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const navEl = ref.current, on = navEl?.querySelector<HTMLElement>('a.on');
    if (!navEl || !on || navEl.scrollWidth <= navEl.clientWidth) return;
    const a = on.getBoundingClientRect(), n = navEl.getBoundingClientRect();
    navEl.scrollLeft += a.left - n.left - (n.width - a.width) / 2;
  }, [active]);
  return (
    <nav className={cx('tabs ap-subnav', className)} ref={ref}>
      {items.map((i) => <Link key={i.key} to={i.to} className={active === i.key ? 'on' : ''} aria-current={active === i.key ? 'page' : undefined}>{i.label}</Link>)}
    </nav>
  );
}

export function Chip({ active, onClick, to, children, dotColor }: { active?: boolean; onClick?: () => void; to?: string; children: ReactNode; dotColor?: string }) {
  const inner = <>{dotColor && <span className="hc-dot" style={{ '--key': dotColor } as CSSProperties} />}{children}</>;
  return to
    ? <Link to={to} className={cx('chip hc-chip', active && 'on')} aria-current={active ? 'page' : undefined}>{inner}</Link>
    : <button type="button" className={cx('chip hc-chip', active && 'on')} aria-pressed={active} onClick={onClick}>{inner}</button>;
}

/** A numbered list of steps. */
export const Steps = ({ items }: { items: ReactNode[] }) => <ol className="steps">{items.map((s, i) => <li key={i}><span>{s}</span></li>)}</ol>;
/** A list with accent dots. */
export const Ticks = ({ items }: { items: ReactNode[] }) => <ul className="ticks">{items.map((s, i) => <li key={i}>{s}</li>)}</ul>;

// ---- command / search palette (`/` on Play, `⌘K` on Creator & Admin) --------------------------
export interface PaletteItem {
  id: string;
  label: string;
  meta?: string;
  to?: string;
  href?: string;
  icon?: IconKind;
  thumb?: string | null;
  keySeed?: string;
  group: string;
  onSelect?: () => void;
}

export function CommandPalette({
  open,
  onClose,
  items,
  placeholder,
  searchGames,
}: {
  open: boolean;
  onClose: () => void;
  items: PaletteItem[];
  placeholder?: string;
  searchGames?: boolean;
}) {
  const [q, setQ] = useState('');
  const [games, setGames] = useState<GameCard[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) { setQ(''); setActiveIdx(0); return; }
    requestAnimationFrame(() => inputRef.current?.focus());
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !searchGames) return;
    let alive = true;
    setLoading(true);
    const timer = setTimeout(() => {
      const url = q.trim() ? `/games?q=${encodeURIComponent(q.trim())}&limit=8&facets=0` : '/games?sort=played&limit=6&facets=0';
      api<{ games: GameCard[] }>(url)
        .then((r) => { if (alive) setGames(r.games || []); })
        .catch(() => { if (alive) setGames([]); })
        .finally(() => { if (alive) setLoading(false); });
    }, q.trim() ? 160 : 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [open, searchGames, q]);

  const needle = q.trim().toLowerCase();
  const gameItems: PaletteItem[] = searchGames
    ? games.map((g) => ({
      id: `game:${g.id}`,
      label: g.title,
      meta: g.tags?.[0] || t('Game', '游戏'),
      to: `/g/${g.slug}`,
      thumb: g.cover,
      keySeed: g.slug,
      group: t('Games', '游戏'),
    }))
    : [];

  const filteredStatic = items.filter((it) => !needle || `${it.label} ${it.meta || ''} ${it.group}`.toLowerCase().includes(needle));
  const combined = [...gameItems, ...filteredStatic];

  useEffect(() => { setActiveIdx(0); }, [q, combined.length]);

  const groups: { name: string; items: (PaletteItem & { flatIndex: number })[] }[] = [];
  let flat = 0;
  for (const it of combined) {
    let g = groups.find((x) => x.name === it.group);
    if (!g) { g = { name: it.group, items: [] }; groups.push(g); }
    g.items.push({ ...it, flatIndex: flat++ });
  }

  const pick = (it: PaletteItem) => {
    onClose();
    if (it.onSelect) { it.onSelect(); return; }
    if (it.href) { followLink(it.href); return; }
    if (it.to) navigate(it.to);
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && combined.length) {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % combined.length);
    } else if (e.key === 'ArrowUp' && combined.length) {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + combined.length) % combined.length);
    } else if (e.key === 'Enter') {
      if (combined[activeIdx]) {
        e.preventDefault();
        pick(combined[activeIdx]);
      } else if (searchGames && q.trim()) {
        e.preventDefault();
        onClose();
        navigate(`/browse?q=${encodeURIComponent(q.trim())}`);
      }
    }
  };

  if (!open) return null;
  return createPortal(
    <div className="hc-palette-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="hc-palette-dialog" role="dialog" aria-modal="true" aria-label={placeholder || t('Search', '搜索')}>
        <div className="hc-search">
          <Icon kind="search" />
          <input
            ref={inputRef}
            className="hc-input"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder={placeholder || t('Search games, creators, pages…', '搜索游戏、创作者、页面…')}
            aria-label={placeholder || t('Search', '搜索')}
          />
        </div>
        <div className="hc-palette-list">
          {groups.map((grp) => (
            <div key={grp.name}>
              <div className="cap">{grp.name}</div>
              {grp.items.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  className={cx('hc-palette-item', it.flatIndex === activeIdx && 'is-on')}
                  style={it.keySeed ? keyStyle(it.keySeed) : undefined}
                  onMouseEnter={() => setActiveIdx(it.flatIndex)}
                  onClick={() => pick(it)}
                >
                  {it.thumb !== undefined ? (
                    <span className="hc-thumb" style={it.keySeed ? keyStyle(it.keySeed) : undefined}>
                      {it.thumb && <img {...coverProps(it.thumb, '96px')} alt="" loading="lazy" decoding="async" />}
                    </span>
                  ) : (
                    <span className="hc-palette-ic"><Icon kind={it.icon || 'search'} /></span>
                  )}
                  <b>{it.label}</b>
                  {it.meta && <span>{it.meta}</span>}
                </button>
              ))}
            </div>
          ))}
          {/* results on their way: rows shaped like the results (skeleton.tsx's look, drawn here to keep this file free of it) */}
          {loading && (
            <div className="skel" role="status" aria-busy="true" aria-label={t('Loading', '加载中')}>
              {[0, 1, 2].map((i) => <div key={i} className="hc-palette-item"><span className="sk sk-art hc-thumb" aria-hidden="true" /><span className="sk sk-t" style={{ width: `${38 + i * 14}%` }} aria-hidden="true" /></div>)}
            </div>
          )}
          {!combined.length && !loading && (
            <p className="hc-mute hc-palette-empty">{t('No matches — try another keyword.', '没有找到，换个词试试。')}</p>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---- pagination -------------------------------------------------------------------------------
export function Pager({ page, pages, href, onPage, compact }: { page: number; pages: number; href?: (p: number) => string; onPage?: (p: number) => void; compact?: boolean }) {
  if (pages <= 1) return null;
  const span = compact ? 1 : 2;
  const around = new Set([1, pages]);
  for (let p = page - span; p <= page + span; p++) if (p >= 1 && p <= pages) around.add(p);
  const list = [...around].sort((a, b) => a - b), out: (number | string)[] = [];
  list.forEach((p, k) => { if (k && p - list[k - 1] > 1) out.push('gap' + p); out.push(p); });
  const go = (p: number, cls: string, label: ReactNode) => href
    ? <Link key={'p' + p + cls} to={href(p)} className={cls}>{label}</Link>
    : <button key={'p' + p + cls} type="button" className={cls} onClick={() => onPage?.(p)}>{label}</button>;
  return (
    <nav className={cx('pager', compact && 'compact')} aria-label={t('Pages', '分页')}>
      {page > 1 ? go(page - 1, 'pg pg-step', <>‹ {t('Prev', '上一页')}</>) : <span className="pg pg-step off">‹ {t('Prev', '上一页')}</span>}
      <span className="pg-nums">{out.map((p) => typeof p === 'string' ? <span key={p} className="pg-gap">…</span> : p === page ? <span key={p} className="pg on" aria-current="page">{p}</span> : go(p, 'pg', p))}</span>
      <span className="pg-of">{t('Page {page} of {pages}', '第 {page} / {pages} 页', { page, pages: num(pages) })}</span>
      {page < pages ? go(page + 1, 'pg pg-step', <>{t('Next', '下一页')} ›</>) : <span className="pg pg-step off">{t('Next', '下一页')} ›</span>}
    </nav>
  );
}

export function ListPager({ page, total, perPage, href, onPage, flush, compact }: {
  page: number; total: number; perPage: number; href?: (p: number) => string; onPage?: (p: number) => void; flush?: boolean; compact?: boolean;
}) {
  const safePer = Math.max(1, perPage);
  const pages = Math.max(1, Math.ceil(Math.max(0, total) / safePer));
  if (pages <= 1 && page <= 1) return null;
  const from = total ? (page - 1) * safePer + 1 : 0;
  const to = Math.min(total, page * safePer);
  return (
    <div className={cx(flush ? 'list-foot' : 'pager-bar', compact && 'pager-compact')}>
      <span className="mute fs-sm num">{t('{from}–{to} of {total}', '第 {from}–{to} 条，共 {total} 条', { from: num(from), to: num(to), total: num(total) })}</span>
      <Pager page={page} pages={pages} href={href} onPage={onPage} compact={compact} />
    </div>
  );
}

export function useClientPage<T>(items: readonly T[], perPage: number, resetDeps: readonly unknown[] = []) {
  const [page, setPage] = useState(1);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setPage(1); }, resetDeps);
  const safePer = Math.max(1, perPage);
  const pages = Math.max(1, Math.ceil(items.length / safePer));
  const cur = Math.min(page, pages);
  useEffect(() => { if (page > pages) setPage(pages); }, [page, pages]);
  const slice = items.slice((cur - 1) * safePer, cur * safePer);
  return { page: cur, pages, setPage, slice, total: items.length, perPage: safePer };
}

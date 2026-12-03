// The component kit. Pages compose these instead of writing their own markup and inline styles, so a change
// to how a button, card, stat or table looks is made once, here and in ui.css.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ButtonHTMLAttributes, type CSSProperties, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { Link, num, t } from '../lib';
import { CountUp } from './count';

const cx = (...c: (string | false | null | undefined | 0)[]) => c.filter(Boolean).join(' ');

// ---- actions ----------------------------------------------------------------------------------
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';
type ButtonOwn = { variant?: ButtonVariant; size?: ButtonSize; block?: boolean; icon?: ReactNode; className?: string; children?: ReactNode };
const btnClass = ({ variant = 'secondary', size = 'md', block, className }: ButtonOwn) => cx('btn', `btn-${variant}`, size !== 'md' && `btn-${size}`, block && 'btn-block', className);

/** A button. Pass `to` for an in-app link or `href` for a plain link that looks like a button. */
export function Button({ variant, size, block, icon, className, children, to, href, target, ...rest }: ButtonOwn & ButtonHTMLAttributes<HTMLButtonElement> & { to?: string; href?: string; target?: string }) {
  const cls = btnClass({ variant, size, block, className }), inner = <>{icon}{children}</>;
  if (to) return <Link to={to} className={cls} onClick={rest.onClick as (() => void) | undefined}>{inner}</Link>;
  if (href) return <a href={href} className={cls} target={target} rel={target ? 'noreferrer' : undefined}>{inner}</a>;
  return <button className={cls} {...rest}>{inner}</button>;
}

/** The big round call to action that sits on a game's poster. */
export function PlayButton({ buy, children, ...rest }: { buy?: boolean; children: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button className={cx('play-btn', buy && 'buy')} {...rest}>{!buy && <span className="play-ico" aria-hidden="true" />}<span>{children}</span></button>;
}

// ---- text -------------------------------------------------------------------------------------
export const Eyebrow = ({ children, tone, className }: { children: ReactNode; tone?: 'accent'; className?: string }) => <span className={cx('eyebrow', tone === 'accent' && 'sig', className)}>{children}</span>;

export type Tone = 'neutral' | 'good' | 'bad' | 'accent' | 'info';
const toneClass = (tone?: Tone) => (tone === 'accent' ? 'sig' : tone && tone !== 'neutral' ? tone : '');

/** A small status label. `dot` adds the coloured dot in front. */
export const Badge = ({ tone, dot = true, children, className }: { tone?: Tone; dot?: boolean; children: ReactNode; className?: string }) =>
  <span className={cx('badge', toneClass(tone), !dot && 'plain', className)}>{children}</span>;

export function StatusBadge({ status }: { status: string }) {
  const map: Record<string, [Tone, string]> = {
    live: ['good', t('Live', '已上线')], draft: ['neutral', t('Draft', '草稿')], offline: ['accent', t('Offline', '已下线')], removed: ['bad', t('Removed', '已移除')],
    verified: ['good', t('Verified', '已验证')], failed: ['bad', t('Failed', '未通过')], queued: ['info', t('Queued', '排队中')], deploying: ['info', t('Deploying', '部署中')], verifying: ['info', t('Verifying', '验证中')],
    paid: ['good', t('Paid', '已支付')], pending: ['accent', t('Pending', '处理中')], rejected: ['bad', t('Rejected', '已拒绝')], refunded: ['neutral', t('Refunded', '已退款')],
    active: ['good', t('Active', '正常')], suspended: ['bad', t('Suspended', '已停用')], disputed: ['bad', t('Disputed', '有争议')], dispute_won: ['good', t('Paid', '已支付')], closed: ['neutral', t('Closed', '已关闭')],
    approved: ['good', t('Approved', '已批准')], denied: ['bad', t('Denied', '已拒绝')], withdrawn: ['neutral', t('Withdrawn', '已撤回')],
  };
  const [tone, label] = map[status] || ['neutral', status];
  return <Badge tone={tone}>{label}</Badge>;
}

// ---- layout -----------------------------------------------------------------------------------
/** The trail above a page title. The last item is the current page and is not a link. */
export function Crumbs({ items }: { items: ({ to: string; label: ReactNode } | ReactNode)[] }) {
  return (
    <nav className="crumbs" aria-label={t('Breadcrumb', '导航路径')}>
      {items.map((it, i) => <span key={i} className="row s">{i > 0 && <i aria-hidden="true">/</i>}{it && typeof it === 'object' && 'to' in (it as object) ? <Link to={(it as { to: string }).to}>{(it as { label: ReactNode }).label}</Link> : <span>{it as ReactNode}</span>}</span>)}
    </nav>
  );
}

/** The top of a page: a breadcrumb (or eyebrow), the title, an optional line under it, actions on the right. */
export function PageHeader({ eyebrow, back, title, sub, actions, badge }: { eyebrow?: ReactNode; back?: { to: string; label: string }; title: ReactNode; sub?: ReactNode; actions?: ReactNode; badge?: ReactNode }) {
  return (
    <header className="page-h">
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
    <div className={cx('card', tone === 'accent' && 'card-accent', className)} style={style}>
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
/** One figure with its label and a line of context. The value rolls up when it first shows. Put several in a StatGrid. */
/** A figure that is nothing yet: 0, $0.00, 0 h. It is never shown in the accent colour, which reads as an alarm. */
const isZero = (v: ReactNode) => (typeof v === 'number' ? v === 0 : typeof v === 'string' && /\d/.test(v) && !/[1-9]/.test(v));
export function Stat({ label, value, sub, tone: wanted, to }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: 'accent'; to?: string }) {
  const tone = isZero(value) ? undefined : wanted;
  const body = <><span className="stat-l">{label}</span><b className="stat-v"><CountUp value={value} /></b>{sub && <small>{sub}</small>}</>;
  return to ? <Link to={to} className={cx('stat', 'is-link', tone && 'stat-accent')}>{body}</Link> : <div className={cx('stat', tone && 'stat-accent')}>{body}</div>;
}
export const StatGrid = ({ children }: { children: ReactNode }) => <div className="stats">{children}</div>;

/** Label and value pairs. */
export const KeyValue = ({ items }: { items: ([ReactNode, ReactNode] | [ReactNode, ReactNode, string] | false | null | undefined)[] }) => (
  <dl className="kv">{items.filter(Boolean).map((it, i) => { const [k, v, cls] = it as [ReactNode, ReactNode, string?]; return <div key={i}><dt>{k}</dt><dd className={cls}>{v}</dd></div>; })}</dl>
);

/** A table that scrolls sideways when it is wider than its box. Use className="n" on numeric cells. When it does scroll,
 *  a shadow on the edge that hides columns says there is more. `stickyEnd` pins the last column (a row's actions) to the
 *  right edge so it stays in view while the rest scrolls under it; `dense` narrows the cell padding for wide tables. */
export function Table({ children, className, stickyEnd, dense }: { children: ReactNode; className?: string; stickyEnd?: boolean; dense?: boolean }) {
  const box = useRef<HTMLDivElement>(null), [more, setMore] = useState({ l: false, r: false });
  useEffect(() => {
    const el = box.current; if (!el) return;
    const check = () => { const l = el.scrollLeft > 1, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1; setMore((m) => (m.l === l && m.r === r ? m : { l, r })); };
    check(); el.addEventListener('scroll', check, { passive: true });
    const ro = new ResizeObserver(check); ro.observe(el); if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => { el.removeEventListener('scroll', check); ro.disconnect(); };
  }, []);
  return <div ref={box} className={cx('tbl-wrap', stickyEnd && 'sticky-end', dense && 'dense', more.l && 'more-l', more.r && 'more-r', className)}><table className="tbl">{children}</table></div>;
}

export type RowAction = { label: ReactNode; onClick: () => void; danger?: boolean } | false | null | undefined;
/** A row's actions behind one compact button, so a table keeps its width however many actions a row has. The list opens
 *  in <body> with position: fixed, so the table's sideways scrolling cannot clip it; it closes on Escape, a click
 *  elsewhere, scrolling or resizing. Arrow keys move between the actions. */
export function RowMenu({ actions, disabled, label }: { actions: RowAction[]; disabled?: boolean; label?: string }) {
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
    <button ref={btn} type="button" className={cx('btn btn-secondary btn-sm row-menu-btn', pos && 'on')} disabled={disabled} aria-haspopup="menu" aria-expanded={!!pos} aria-label={label} onClick={() => (pos ? close() : open())}>
      {t('Actions', '操作')}<span className="row-menu-caret" aria-hidden="true" />
    </button>
    {pos && createPortal(<div ref={list} className="pop row-menu" role="menu" onKeyDown={move} style={{ position: 'fixed', right: pos.right, ...(pos.up ? { top: 'auto', bottom: innerHeight - pos.top } : { top: pos.top }) }}>
      {items.map((a, i) => <button key={i} type="button" role="menuitem" className={a.danger ? 'bad' : undefined} onClick={() => { close(true); a.onClick(); }}>{a.label}</button>)}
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
  return <div className="share">{items.map((i, k) => <div className="share-row" key={k}><span className="clip">{i.name}</span><div className="share-bar"><i style={{ width: `${Math.max(i.value ? 2 : 0, (i.value / max) * 100)}%` }} /></div><span className="num">{i.note ?? i.value}</span></div>)}</div>;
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
export function Notice({ tone = 'accent', title, children, actions, role }: { tone?: 'accent' | 'bad' | 'good' | 'info'; title?: ReactNode; children?: ReactNode; actions?: ReactNode; role?: string }) {
  return (
    <div className={cx('notice', tone !== 'accent' && tone)} role={role}>
      <div className="grow">{title && <b className="notice-t">{title}</b>}{children && <div className={title ? 'mute' : ''}>{children}</div>}</div>
      {actions && <div className="row wrapx notice-a">{actions}</div>}
    </div>
  );
}

export function EmptyState({ title, children, action, compact }: { title: ReactNode; children?: ReactNode; action?: ReactNode; compact?: boolean }) {
  return <div className={cx('empty', compact && 'compact')}><div className="empty-ico" aria-hidden="true" /><h3>{title}</h3>{children && <p>{children}</p>}{action && <div className="empty-a">{action}</div>}</div>;
}

export const Spinner = () => <div className="spinner" role="status" aria-label={t('Loading', '加载中')} />;

/**
 * A dialog over the page. `game`: it holds a running game (the preview). Esc and a click beside it then do not close it,
 * since both happen all the time while playing and would end the game; its Close button does. Nothing around the game
 * is blurred, faded in or moved either, and the page under it is not drawn (html.game-open): the browser then puts the
 * game's frame on screen just as on the game's own page. Anything more around the frame (a backdrop-filter, an animated
 * or see-through layer, the page drawing beneath, the dialog's own scrolling clip) makes it go through extra GPU work,
 * which on some systems left torn, smeared copies of the game's picture on screen.
 */
export function Modal({ children, onClose, wide, game }: { children: ReactNode; onClose: () => void; wide?: boolean; game?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (game) return; const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, [onClose, game]);
  // Open in front of the person, wherever they had scrolled: the page behind stops scrolling, focus moves into the
  // dialog and returns to what opened it on close.
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null, html = document.documentElement, was = html.style.overflow;
    html.style.overflow = 'hidden'; box.current?.focus({ preventScroll: true });
    if (game) html.classList.add('game-open');
    return () => { html.style.overflow = was; if (game) html.classList.remove('game-open'); back?.focus?.({ preventScroll: true }); };
  }, [game]);
  // Rendered into <body> so no transformed or filtered ancestor can capture its position: fixed.
  return createPortal(<div className={game ? 'modal modal-game' : 'modal'} onMouseDown={(e) => { if (!game && e.target === e.currentTarget) onClose(); }}><div role="dialog" aria-modal="true" tabIndex={-1} ref={box} className={wide ? 'wide' : ''}>{children}</div></div>, document.body);
}

export function Code({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1400); }); };
  return <div className="code ink"><span>{text}</span><button className={cx('btn btn-secondary btn-sm copy', done && 'done')} onClick={copy}>{done ? t('Copied', '已复制') : t('Copy', '复制')}</button></div>;
}

// ---- forms ------------------------------------------------------------------------------------
/**
 * A "?" next to a field's label that explains the field. The explanation shows while the pointer is over it or it has
 * keyboard focus, and a tap pins it open (tap again, Escape or a tap elsewhere closes it). It is drawn in a layer above
 * the page, kept inside the window, so a card's edge never cuts it off. Clicking it never reaches the field it labels.
 * It is a span with a button role rather than a <button>, so a <label> around it still labels its input, not the "?".
 */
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
/** A label with an optional "?" explanation, for labels written next to their control (rows of small inputs, switches). */
export const Label = ({ children, help }: { children: ReactNode; help?: ReactNode }) => <span className="help-label">{children}{help && <Help text={help} />}</span>;
export const Field = ({ label, hint, help, children }: { label: ReactNode; hint?: ReactNode; help?: ReactNode; children: ReactNode }) =>
  <label className="field"><span className="help-label">{label}{help && <Help text={help} />}</span>{children}{hint && <small className="field-hint">{hint}</small>}</label>;
export const Input = ({ className, mono, ...p }: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean }) => <input className={cx('input', mono && 'mono', className)} {...p} />;
export const Select = ({ className, ...p }: SelectHTMLAttributes<HTMLSelectElement>) => <select className={cx('input', className)} {...p} />;
/** Accessible pill dropdown with keyboard navigation and origin-aware popover scaling. */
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
export const Textarea = ({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea className={cx('input', className)} {...p} />;
export const Switch = (p: InputHTMLAttributes<HTMLInputElement>) => <input type="checkbox" className="switch" {...p} />;
/** A search box with its icon. */
export const SearchInput = ({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) => <label className={cx('search', className)}><input className="input" type="search" {...p} /></label>;

/** A row of mutually exclusive options. */
export function Segmented<T extends string>({ options, value, onChange, wrap, label }: { options: [T, ReactNode][]; value: T; onChange: (v: T) => void; wrap?: boolean; label?: string }) {
  return <div className={cx('seg', wrap && 'wrapx')} role="tablist" aria-label={label}>{options.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={value === k} className={value === k ? 'on' : ''} onClick={() => onChange(k)}>{l}</button>)}</div>;
}

/** Page-level navigation between sibling views (console tabs, admin tabs). */
export function Tabs({ items, active }: { items: { key: string; to: string; label: ReactNode }[]; active: string }) {
  // On a narrow screen the tab row scrolls sideways: keep the current tab in sight.
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = ref.current, on = nav?.querySelector<HTMLElement>('a.on');
    if (!nav || !on || nav.scrollWidth <= nav.clientWidth) return;
    const a = on.getBoundingClientRect(), n = nav.getBoundingClientRect();
    nav.scrollLeft += a.left - n.left - (n.width - a.width) / 2;
  }, [active]);
  return <nav className="tabs" ref={ref}>{items.map((i) => <Link key={i.key} to={i.to} className={active === i.key ? 'on' : ''}>{i.label}</Link>)}</nav>;
}

export function Chip({ active, onClick, to, children }: { active?: boolean; onClick?: () => void; to?: string; children: ReactNode }) {
  return to ? <Link to={to} className={cx('chip', active && 'on')}>{children}</Link> : <button type="button" className={cx('chip', active && 'on')} onClick={onClick}>{children}</button>;
}

/** A numbered list of steps. */
export const Steps = ({ items }: { items: ReactNode[] }) => <ol className="steps">{items.map((s, i) => <li key={i}><span>{s}</span></li>)}</ol>;
/** A list with accent dots. */
export const Ticks = ({ items }: { items: ReactNode[] }) => <ul className="ticks">{items.map((s, i) => <li key={i}>{s}</li>)}</ul>;

// ---- pagination -------------------------------------------------------------------------------
/** Numbered pages: first, last, the pages around this one, and gaps between. Pages can be links (href) or buttons (onPage). */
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

/** Range counter + numbered pager. Use `flush` inside a Card, `compact` inside narrow dialogs/drawers. */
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

/** Client-side pagination over a bounded array; clamps automatically if the list shrinks and resets on dependency changes. */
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

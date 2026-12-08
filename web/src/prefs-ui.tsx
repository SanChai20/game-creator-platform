// The site's language menu and day/night switch: in the top bar/sidebar (main.tsx), and in the full-window
// Workbench, which uses the compact single-button style.
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { LANGS, setLang, t, useLang, type Lang } from './lib';
import { Icon } from './ui/icons';
import { onTheme, setTheme, theme } from './ui/theme';

/** The language menu: a floating popover listing all platform languages with checkmark state and keyboard/outside-click close. */
/** `popClassName`: a class on the menu itself, for a page whose menus have a look of their own (the workbench's). */
export function LangPicker({ short, className, up, portal, popClassName }: { short?: boolean; className?: string; up?: boolean; portal?: boolean; popClassName?: string }) {
  const lang = useLang(), cur = LANGS.find((l) => l.code === lang)!;
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number; width: number; maxHeight: number }>();
  const menuId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !portal) return;
    const viewport = window.visualViewport;
    const place = () => {
      const anchor = triggerRef.current?.getBoundingClientRect(), menu = menuRef.current;
      if (!anchor || !menu) return;
      const gap = 8;
      const viewLeft = viewport?.offsetLeft ?? 0, viewTop = viewport?.offsetTop ?? 0;
      const viewWidth = viewport?.width ?? document.documentElement.clientWidth;
      const viewHeight = viewport?.height ?? document.documentElement.clientHeight;
      const above = anchor.top - viewTop - gap * 2;
      const below = viewTop + viewHeight - anchor.bottom - gap * 2;
      const menuHeight = menu.scrollHeight;
      const prefer = up ? above : below, alternate = up ? below : above;
      const opensUp = prefer >= menuHeight || prefer >= alternate ? Boolean(up) : !up;
      const maxHeight = Math.max(0, opensUp ? above : below);
      const width = Math.max(0, Math.min(196, viewWidth - gap * 2));
      const left = Math.max(viewLeft + gap, Math.min(up ? anchor.left : anchor.right - width, viewLeft + viewWidth - width - gap));
      const top = opensUp ? anchor.top - gap - Math.min(menuHeight, maxHeight) : anchor.bottom + gap;
      setPosition({ left, top, width, maxHeight });
    };
    place();
    const frame = requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    viewport?.addEventListener('resize', place);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      viewport?.removeEventListener('resize', place);
    };
  }, [open, portal, up]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (!wrapRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      if (portal) {
        e.preventDefault();
        e.stopPropagation();
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, portal]);

  const onMenuKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'Tab') {
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
      return;
    }
    const items = Array.from(menuRef.current?.querySelectorAll('button') || []);
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? (current + 1) % items.length
      : e.key === 'ArrowUp' ? (current - 1 + items.length) % items.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    items[next]?.focus();
  };

  const menu = open && (
    <div ref={menuRef} id={menuId} className={'pop surface-float lang-pop' + (up ? ' is-up' : '') + (portal ? ' is-portaled' : '') + (popClassName ? ' ' + popClassName : '')}
      role="menu" aria-label={t('Language', '语言')} onKeyDown={portal ? onMenuKey : undefined} style={portal ? position : undefined}>
      {LANGS.map((l) => (
        <button key={l.code} type="button" role="menuitemradio" aria-checked={l.code === lang} lang={l.tag}
          className={l.code === lang ? 'on' : ''} onClick={() => {
            setOpen(false);
            if (portal) triggerRef.current?.focus({ preventScroll: true });
            void setLang(l.code as Lang);
          }}>
          <span>{l.name}</span>
          {l.code === lang && <span className="lang-chk" aria-hidden="true">✓</span>}
        </button>
      ))}
    </div>
  );
  return (
    <div className="lang-menu" ref={wrapRef}>
      <button ref={triggerRef} type="button" className={'lang' + (short ? '' : ' foot-lang') + (className ? ' ' + className : '')}
        onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        aria-label={t('Language', '语言')} title={t('Language', '语言')}>
        <Icon kind="globe" /><span>{short ? cur.short : cur.name}</span><i aria-hidden="true" />
      </button>
      {open && portal ? createPortal(menu, document.body) : menu}
    </div>
  );
}

/** Day or night. Renders the 2-button pill `.hc-theme` across Play, Creator, and Admin; compact single button in Workbench. */
export function ThemeSwitch({ label, compact, className }: { label?: boolean; compact?: boolean; className?: string }) {
  const cur = useSyncExternalStore(onTheme, theme), next = cur === 'night' ? 'day' : 'night';
  const isWb = typeof document !== 'undefined' && document.documentElement.dataset.workbench === '1';
  if (compact || label || isWb) {
    const name = cur === 'night' ? t('Dark', '深色') : t('Light', '浅色');
    return (
      <button type="button" className={(label ? 'tool-btn' : 'icon-btn') + (className ? ' ' + className : '')} onClick={() => setTheme(next)} aria-label={t('Switch theme', '切换主题')} title={t('Switch theme', '切换主题')}>
        <Icon kind={cur === 'night' ? 'moon' : 'sun'} />
        {label && <span>{t('Theme', '主题')}: {name}</span>}
      </button>
    );
  }
  return (
    <div className={'hc-theme' + (className ? ' ' + className : '')} role="group" aria-label={t('Theme', '日夜模式')}>
      <button type="button" aria-pressed={cur === 'day'} title={t('Light', '日间')} onClick={() => setTheme('day')}>
        <Icon kind="sun" /><span className="hc-sr">{t('Light', '日间')}</span>
      </button>
      <button type="button" aria-pressed={cur === 'night'} title={t('Dark', '夜间')} onClick={() => setTheme('night')}>
        <Icon kind="moon" /><span className="hc-sr">{t('Dark', '夜间')}</span>
      </button>
    </div>
  );
}

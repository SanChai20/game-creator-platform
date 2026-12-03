// The site's language menu and day/night switch: in the top bar/sidebar (main.tsx), and in the full-window
// Workbench, which uses the compact single-button style.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { LANGS, setLang, t, useLang, type Lang } from './lib';
import { Icon } from './ui/icons';
import { onTheme, setTheme, theme } from './ui/theme';

/** The language menu: a floating popover listing all platform languages with checkmark state and keyboard/outside-click close. */
export function LangPicker({ short, className, up }: { short?: boolean; className?: string; up?: boolean }) {
  const lang = useLang(), cur = LANGS.find((l) => l.code === lang)!;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <div className="lang-menu" ref={wrapRef}>
      <button type="button" className={'lang' + (short ? '' : ' foot-lang') + (className ? ' ' + className : '')}
        onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} aria-label={t('Language', '语言')} title={t('Language', '语言')}>
        <Icon kind="globe" /><span>{short ? cur.short : cur.name}</span><i aria-hidden="true" />
      </button>
      {open && (
        <div className={'pop surface-float lang-pop' + (up ? ' is-up' : '')} role="menu" aria-label={t('Language', '语言')}>
          {LANGS.map((l) => (
            <button key={l.code} type="button" role="menuitemradio" aria-checked={l.code === lang} lang={l.tag}
              className={l.code === lang ? 'on' : ''} onClick={() => { setOpen(false); void setLang(l.code as Lang); }}>
              <span>{l.name}</span>
              {l.code === lang && <span className="lang-chk" aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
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

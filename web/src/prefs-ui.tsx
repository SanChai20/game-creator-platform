// The site's language menu and day/night switch: in the top bar and footer (main.tsx), and in the full-window
// Workbench, which has neither.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { LANGS, setLang, t, useLang, type Lang } from './lib';
import { Icon } from './ui/icons';
import { onTheme, setTheme, theme } from './ui/theme';

const GlobeIcon = () => (
  <svg className="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <circle cx="10" cy="10" r="7.5" />
    <path d="M2.8 10h14.4M10 2.5c2.2 2.2 3.2 4.8 3.2 7.5S12.2 15.3 10 17.5C7.8 15.3 6.8 12.7 6.8 10S7.8 4.7 10 2.5Z" />
  </svg>
);

/** The language menu: a floating popover listing all platform languages with checkmark state and keyboard/outside-click close. */
export function LangPicker({ short, className }: { short?: boolean; className?: string }) {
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
        <GlobeIcon /><span>{short ? cur.short : cur.name}</span><i aria-hidden="true" />
      </button>
      {open && (
        <div className="pop surface-float lang-pop" role="menu" aria-label={t('Language', '语言')}>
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

/** Day or night. It follows the device until someone picks one here. */
export function ThemeSwitch({ label, className }: { label?: boolean; className?: string }) {
  const cur = useSyncExternalStore(onTheme, theme), next = cur === 'night' ? 'day' : 'night';
  const name = cur === 'night' ? t('Dark', '深色') : t('Light', '浅色');
  return <button type="button" className={(label ? 'tool-btn' : 'icon-btn') + (className ? ' ' + className : '')} onClick={() => setTheme(next)} aria-label={t('Switch theme', '切换主题')} title={t('Switch theme', '切换主题')}><Icon kind={cur === 'night' ? 'moon' : 'sun'} />{label && <span>{t('Theme', '主题')}: {name}</span>}</button>;
}

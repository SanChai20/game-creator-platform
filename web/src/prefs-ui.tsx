// The site's language menu and day/night switch: in the top bar and footer (main.tsx), and in the full-window
// Workbench, which has neither.
import { useSyncExternalStore } from 'react';
import { LANGS, setLang, t, useLang, type Lang } from './lib';
import { Icon } from './ui/icons';
import { onTheme, setTheme, theme } from './ui/theme';

/** The language menu: a native select (keyboard, screen readers and phones get their own picker), showing a short code in the top bar. */
export function LangPicker({ short, className }: { short?: boolean; className?: string }) {
  const lang = useLang(), cur = LANGS.find((l) => l.code === lang)!;
  return (
    <label className={'lang' + (short ? '' : ' foot-lang') + (className ? ' ' + className : '')} title={t('Language', '语言')}>
      <span aria-hidden="true">{short ? cur.short : cur.name}</span><i aria-hidden="true" />
      <select value={lang} onChange={(e) => void setLang(e.target.value as Lang)} aria-label={t('Language', '语言')}>
        {LANGS.map((l) => <option key={l.code} value={l.code} lang={l.tag}>{l.name}</option>)}
      </select>
    </label>
  );
}

/** Day or night. It follows the device until someone picks one here. */
export function ThemeSwitch({ label, className }: { label?: boolean; className?: string }) {
  const cur = useSyncExternalStore(onTheme, theme), next = cur === 'night' ? 'day' : 'night';
  const name = cur === 'night' ? t('Dark', '深色') : t('Light', '浅色');
  return <button type="button" className={(label ? 'tool-btn' : 'icon-btn') + (className ? ' ' + className : '')} onClick={() => setTheme(next)} aria-label={t('Switch theme', '切换主题')} title={t('Switch theme', '切换主题')}><Icon kind={cur === 'night' ? 'moon' : 'sun'} />{label && <span>{t('Theme', '主题')}: {name}</span>}</button>;
}

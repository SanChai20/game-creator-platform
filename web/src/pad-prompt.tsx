import { useEffect, useRef, useState } from 'react';
import { navigate, t } from './lib';
import { onPad } from './gamepad';
import { Button } from './ui';

/** When a controller connects on an ordinary page: offer big-screen mode once per visit. */
export function PadPrompt() {
  const [show, setShow] = useState(false), asked = useRef(false);
  useEffect(() => onPad((on) => {
    if (!on) { setShow(false); return; }
    if (asked.current || location.pathname === '/tv' || new URLSearchParams(location.search).get('tv') === '1') return;
    try { if (sessionStorage.getItem('gcp_pad_prompt')) return; sessionStorage.setItem('gcp_pad_prompt', '1'); } catch { /* storage blocked */ }
    asked.current = true; setShow(true);
  }), []);
  if (!show) return null;
  return (
    <div className="tv-prompt" role="dialog" aria-modal="true" aria-label={t('Controller connected', '已连接手柄')}>
      <b>{t('Controller connected', '已连接手柄')}</b>
      <span className="hc-mute hc-small">{t('Browse and play with it in big-screen mode.', '在大屏模式下用手柄浏览和游玩。')}</span>
      <span className="hc-row">
        <Button size="sm" variant="ink" onClick={() => { setShow(false); navigate('/tv'); }}>{t('Open big screen', '打开大屏模式')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setShow(false)}>{t('Not now', '暂不')}</Button>
      </span>
    </div>
  );
}

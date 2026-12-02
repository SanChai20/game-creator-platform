// The preview's screen tools, shared by the console's preview dialog (pages/Project.tsx) and the Workbench's preview pane
// (workbench/preview.tsx): which screen the game plays on (the current screen, a phone or a tablet, upright or sideways)
// and the size it gets. The dialog shows them as a roomy bar with labels; the Workbench as a slim row of icon buttons.
import { useLayoutEffect, useState, type ReactNode, type RefObject } from 'react';
import { t } from './lib';
import { Button } from './ui';
import type { Orientation, StageViewport } from './player';
import { defaultPreviewOrientation, resolvePreviewFrame, type PreviewDevice, type PreviewFrame, type PreviewOrientation } from './preview-viewport';

export interface PreviewScreen {
  device: PreviewDevice;
  orient: PreviewOrientation;
  pick(next: PreviewDevice): void;
  rotate(): void;
  /** Back to the current screen, for a newly opened game that declared this orientation. */
  reset(game: Orientation): void;
  frame: PreviewFrame;
  /** What the Stage gets: null on the current screen, else the simulated device. */
  viewport: StageViewport | null;
  /** The room measured: the box's width, and the fit element's height (0 without one). */
  room: { w: number; h: number };
}

/** The preview's screen: the device picked, and the frame it resolves to in the room the preview has. `box` is the element
    the game's width is measured on; `fit`, when given, limits the device's height to an element's (the Workbench pane)
    with a bezel of `chrome` px, instead of the dialog's room under the window. */
export function usePreviewScreen(on: boolean, game: Orientation, box: RefObject<HTMLElement | null>, fit?: { height: RefObject<HTMLElement | null>; chrome: number }): PreviewScreen {
  const [device, setDevice] = useState<PreviewDevice>('current'), [orient, setOrient] = useState<PreviewOrientation>(() => defaultPreviewOrientation('phone', game));
  const [win, setWin] = useState(() => ({ vw: typeof innerWidth === 'number' ? innerWidth : 1440, vh: typeof innerHeight === 'number' ? innerHeight : 900, cw: 0, ch: 0 }));
  const tall = fit?.height;
  useLayoutEffect(() => {
    if (!on) return;
    const sync = () => setWin((o) => {
      const n = { vw: innerWidth, vh: innerHeight, cw: box.current?.clientWidth ?? 0, ch: tall?.current?.clientHeight ?? 0 };
      return n.vw === o.vw && n.vh === o.vh && n.cw === o.cw && n.ch === o.ch ? o : n;
    });
    sync();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
    for (const el of [box.current, tall?.current]) if (el) ro?.observe(el);
    addEventListener('resize', sync);
    return () => { ro?.disconnect(); removeEventListener('resize', sync); };
  }, [on, box, tall]);
  const frame = resolvePreviewFrame({ device, orientation: orient, containerW: win.cw, viewportW: win.vw, viewportH: win.vh, containerH: fit ? win.ch : undefined, chrome: fit?.chrome });
  return {
    device, orient, frame, room: { w: win.cw, h: win.ch },
    viewport: device === 'current' ? null : { device, w: frame.w, h: frame.h, displayW: frame.displayW, displayH: frame.displayH, scale: frame.scale, touch: frame.touch },
    pick: (next) => { setDevice(next); if (next !== 'current') setOrient(defaultPreviewOrientation(next, game)); },
    rotate: () => setOrient((o) => (o === 'portrait' ? 'landscape' : 'portrait')),
    reset: (g) => { setDevice('current'); setOrient(defaultPreviewOrientation('phone', g)); },
  };
}

const ICON: Record<PreviewDevice, ReactNode> = {
  current: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>,
  phone: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2" /><path d="M11 18h2" /></svg>,
  tablet: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M11 18h2" /></svg>,
};
const ROTATE = <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 0 1-15.5 6.3M3 12a9 9 0 0 1 15.5-6.3" /><path d="M18.5 2.5v3.5h-3.5M5.5 21.5V18h3.5" /></svg>;
const deviceName = (d: PreviewDevice) => (d === 'current' ? t('Current screen', '当前屏幕') : d === 'phone' ? t('Phone', '手机') : t('Tablet', '平板'));

/** Current screen / Phone / Tablet, and Portrait / Landscape for a device. compact: icon buttons, the names in tooltips. */
export function DeviceSwitch({ screen, compact = false }: { screen: PreviewScreen; compact?: boolean }) {
  const { device, orient, pick, rotate } = screen;
  const rotateLabel = orient === 'portrait' ? t('Switch to landscape', '切换为横屏') : t('Switch to portrait', '切换为竖屏');
  if (compact) return (
    <>
      <div className="pv-ico-set" role="group" aria-label={t('Preview screen size', '预览屏幕尺寸')}>
        {(['current', 'phone', 'tablet'] as const).map((d) => (
          <button key={d} type="button" data-testid={`preview-mode-${d}`} className={'pv-ico' + (device === d ? ' on' : '')} aria-pressed={device === d} onClick={() => pick(d)} title={deviceName(d)} aria-label={deviceName(d)}>{ICON[d]}</button>
        ))}
      </div>
      {device !== 'current' && <button type="button" className="pv-ico" data-testid="preview-rotate" onClick={rotate} title={rotateLabel} aria-label={rotateLabel}>{ROTATE}</button>}
    </>
  );
  return (
    <div className="pv-modes">
      <div className="seg" role="group" aria-label={t('Preview screen size', '预览屏幕尺寸')}>
        {(['current', 'phone', 'tablet'] as const).map((d) => (
          <button key={d} type="button" data-testid={`preview-mode-${d}`} className={device === d ? 'on' : undefined} aria-pressed={device === d} onClick={() => pick(d)}>
            {ICON[d]}<span>{deviceName(d)}</span>
          </button>
        ))}
      </div>
      {device !== 'current' && (
        <Button size="sm" className="pv-rot" data-testid="preview-rotate" onClick={rotate} aria-label={rotateLabel}>
          {ROTATE}<span>{orient === 'portrait' ? t('Portrait', '竖屏') : t('Landscape', '横屏')}</span>
        </Button>
      )}
    </div>
  );
}

/** The size the game gets, in its own pixels, and the zoom it is drawn at when it does not fit. */
export function PreviewSize({ frame, compact = false }: { frame: PreviewFrame; compact?: boolean }) {
  return (
    <span className={compact ? 'pv-dim-c' : 'pv-dim'} data-testid="preview-dimensions" title={compact ? t('The size the game gets', '游戏获得的画面尺寸') : undefined}>
      {frame.w} × {frame.h}
      {frame.scale < 0.995 && <small>· {Math.round(frame.scale * 100)}%</small>}
    </span>
  );
}

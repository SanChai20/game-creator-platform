// Which kind of device this is (phone, tablet or computer), as the compatibility check and the store see it. The store
// asks for the games made for it (src/routes/api.ts, listGames device): a computer-only engine export is never offered on
// a phone.
import type { Device } from './compat';

export function deviceKind(touch = typeof navigator !== 'undefined' && (navigator.maxTouchPoints > 0 || 'ontouchstart' in globalThis)): Device {
  if (typeof navigator === 'undefined' || typeof screen === 'undefined') return 'desktop';
  const uad = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData, ua = navigator.userAgent;
  const short = Math.min(screen.width, screen.height), fine = typeof matchMedia === 'function' && matchMedia('(any-pointer: fine)').matches;
  if (uad?.mobile || /iPhone|iPod|Android.+Mobile|Mobile Safari/.test(ua) && short < 600) return 'mobile';
  if (/iPad|Tablet|Android(?!.+Mobile)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) || (touch && !fine)) return short < 600 ? 'mobile' : 'tablet';
  return 'desktop';
}

let computer: boolean | null = null;
/**
 * A computer (Windows, macOS, Linux) rather than a phone or tablet. The workbench and the other tools that develop a
 * game (a terminal command, a folder to upload) need one, so on phones and tablets they are left out of the menus and
 * their pages say to open them on a computer. Asked once: a device does not change kind while the page is open.
 */
export function onComputer(): boolean {
  if (computer === null) { try { computer = deviceKind() === 'desktop'; } catch { computer = true; } }
  return computer;
}

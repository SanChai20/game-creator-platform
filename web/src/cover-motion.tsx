// A game's moving cover (src/cover-motion.ts): a short silent loop, an MP4, WebM or animated GIF, laid over the still
// cover. The still cover is always drawn underneath and shows first; the loop fades in once it is actually playing.
//   auto:  plays while at least half of it is on screen (the home spotlight, the game page's poster), pauses off screen
//   hover: plays while the pointer is over its card (store cards); nothing loads until then
// Nothing moves, and nothing is downloaded, for players who ask for reduced motion or data saving, on a slow
// connection, or for an adults-only game.
import { useEffect, useRef, useState } from 'react';

type Conn = { saveData?: boolean; effectiveType?: string };
/** Whether moving covers may play on this device right now. */
export function motionAllowed(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
  if (window.matchMedia?.('(prefers-reduced-data: reduce)').matches) return false;
  const c = (navigator as Navigator & { connection?: Conn }).connection;
  if (c?.saveData || /(^|-)2g$/.test(c?.effectiveType || '')) return false;
  return true;
}
const hoverable = () => typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
const isGif = (src: string) => /\.gif(\?|$)/i.test(src);

export function CoverMotion({ src, mode = 'auto', mature, className }: { src?: string | null; mode?: 'auto' | 'hover'; mature?: boolean | string[]; className?: string }) {
  const ref = useRef<HTMLVideoElement & HTMLImageElement>(null);
  const [want, setWant] = useState(false);   // on screen (auto) or under the pointer (hover)
  const [shown, setShown] = useState(false); // playing: fade in over the still cover
  const [ok] = useState(() => motionAllowed() && (mode === 'auto' || hoverable()));
  const [loaded, setLoaded] = useState(false);
  const adult = Array.isArray(mature) ? mature.length > 0 : !!mature;
  const on = ok && !adult && !!src;

  // what makes it want to play: being seen, or the pointer over the card around it
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    if (mode === 'hover') {
      const host = (el.closest('a, .pl-card, [data-motion-host]') as HTMLElement | null) || el.parentElement;
      if (!host) return;
      const enter = () => { if (!document.hidden) setWant(true); }, leave = () => setWant(false);
      // a hidden tab plays nothing, even with the pointer or focus still on the card
      const vis = () => { if (document.hidden) setWant(false); };
      host.addEventListener('pointerenter', enter); host.addEventListener('pointerleave', leave);
      host.addEventListener('focusin', enter); host.addEventListener('focusout', leave);
      document.addEventListener('visibilitychange', vis);
      return () => { host.removeEventListener('pointerenter', enter); host.removeEventListener('pointerleave', leave); host.removeEventListener('focusin', enter); host.removeEventListener('focusout', leave); document.removeEventListener('visibilitychange', vis); };
    }
    if (typeof IntersectionObserver === 'undefined') { setWant(true); return; }
    const io = new IntersectionObserver(([e]) => setWant(e.isIntersecting && e.intersectionRatio >= 0.5), { threshold: [0, 0.5, 1] });
    io.observe(el);
    // a hidden tab plays nothing
    const vis = () => { if (document.hidden) setWant(false); else { io.unobserve(el); io.observe(el); } };
    document.addEventListener('visibilitychange', vis);
    return () => { io.disconnect(); document.removeEventListener('visibilitychange', vis); };
  }, [on, mode]);

  // load on first want, then play and pause with it
  useEffect(() => {
    if (want && !loaded) setLoaded(true);
    const el = ref.current;
    if (!on || !el || !src || isGif(src)) { if (!want) setShown(false); return; }
    if (want && loaded) {
      el.muted = true;
      const p = el.play();
      if (p) p.catch(() => setShown(false));   // a browser that refuses autoplay (low power mode) keeps the still
    } else if (!want) { el.pause(); if (mode === 'hover') setShown(false); }
  }, [want, loaded, on, src, mode]);

  if (!on) return null;
  const cls = 'cover-motion' + (shown && (want || mode === 'auto') ? ' on' : '') + (className ? ' ' + className : '');
  if (isGif(src!)) {
    return <img ref={ref} className={cls} src={loaded && want ? src! : undefined} alt="" aria-hidden="true" decoding="async" onLoad={() => setShown(true)} />;
  }
  return (
    <video ref={ref} className={cls} src={loaded ? src! : undefined} muted loop playsInline autoPlay={false} preload="none" disablePictureInPicture disableRemotePlayback
      aria-hidden="true" tabIndex={-1} onPlaying={() => setShown(true)} onError={() => setShown(false)} />
  );
}

// Which of a game's two covers suits a frame: the optional 3:4 portrait cover (update_project portrait) or the 16:9
// cover. A frame is "tall" when the portrait, filling it, keeps more of itself than the 16:9 cover letterboxed in it
// does: a 3:4 picture cropped to a w:h frame keeps 0.75 / (w/h) of its height, a 16:9 one fitted inside shows on
// (w/h) / (16/9) of the frame, and the two are equal at w/h = sqrt(4/3), about 1.15.
import { useEffect, useState, type RefObject } from 'react';

const TALL_BELOW = Math.sqrt(4 / 3);

/** Whether the element is tall enough to show a portrait cover instead of the 16:9 one; false while there is none. */
export function useTallFrame(ref: RefObject<HTMLElement | null>, hasPortrait: boolean): boolean {
  const [tall, setTall] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || !hasPortrait || typeof ResizeObserver === 'undefined') { setTall(false); return; }
    const check = () => { const { width, height } = el.getBoundingClientRect(); setTall(width > 0 && height > 0 && width / height < TALL_BELOW); };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, hasPortrait]);
  return hasPortrait && tall;
}

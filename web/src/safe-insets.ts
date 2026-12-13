// The insets the player keeps the game inside (or tells an edge-to-edge game about) while the stage fills the screen.
// This file is the part that decides; player.tsx measures env(safe-area-inset-*) and applies the result.
//
// iPhone and iPad report them accurately (the notch or Dynamic Island, the rounded corners, the home indicator), so they
// are used as they come. Android browsers do not always: on some phones a game in fullscreen showed a black band across the
// top in both orientations and on the cutout side as well in landscape. The browser reported the hidden status bar's
// height as a top inset, also with the phone on its side, while the window itself was already kept clear of the camera
// cutout, so the game was moved down twice. On Android a cutout only ever sits on a short edge of the screen (Android
// does not allow one on a long edge), and an inset can only matter where the window reaches that edge of the screen.

export type Insets = { top: number; right: number; bottom: number; left: number };

export interface InsetScene {
  /** Apple's phones and tablets: the insets are taken as reported. */
  ios: boolean;
  /** window.innerWidth and innerHeight. */
  innerW: number; innerH: number;
  /** screen.width and screen.height (CSS px). */
  screenW: number; screenH: number;
}

/** A few px of rounding between the window and the screen are not a gap. */
const GAP_SLACK = 2;

export function fitInsets(raw: Insets, s: InsetScene): Insets {
  if (s.ios) return raw;
  const landscape = s.innerW > s.innerH;
  // How much of the screen's long side the window does not cover: the browser or the system kept it off a cutout or a bar.
  const screenLong = Math.max(s.screenW, s.screenH), innerLong = landscape ? s.innerW : s.innerH;
  const gap = screenLong > 0 && innerLong > 0 && screenLong - innerLong > GAP_SLACK ? screenLong - innerLong : 0;
  const short = (v: number) => Math.max(0, v - gap);
  return landscape
    ? { top: 0, bottom: 0, left: short(raw.left), right: short(raw.right) }
    : { left: 0, right: 0, top: short(raw.top), bottom: short(raw.bottom) };
}

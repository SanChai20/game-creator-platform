// HearthCade 2027 · Key Colour system.
// Every game and category carries its own --key, --on-key, and --key-rgb.
// Zero violet anywhere. Every swatch's onKey passes WCAG AA for large text (3:1); Ember, Neon, Tidal and Forest keep
// white for their look and reach 3.7 to 4.15:1, so small text on them is always the solid onKey, never a faded one.
import type { CSSProperties } from 'react';

export interface KeyColor {
  hex: string;
  onKey: string;
  rgb: string;
  name: string;
  zh: string;
}

export const KEY_COLORS: readonly KeyColor[] = [
  { hex: '#e8512a', onKey: '#ffffff', rgb: '232 81 42',   name: 'Ember',   zh: '余烬橙' },
  { hex: '#e8336b', onKey: '#ffffff', rgb: '232 51 107',  name: 'Neon',    zh: '霓虹红' },
  { hex: '#3a4bd6', onKey: '#ffffff', rgb: '58 75 214',   name: 'Cobalt',  zh: '深海蓝' },
  { hex: '#8bbf3a', onKey: '#111a05', rgb: '139 191 58',  name: 'Meadow',  zh: '嫩草绿' },
  { hex: '#6fb7e8', onKey: '#0d1a24', rgb: '111 183 232', name: 'Glacier', zh: '冰川蓝' },
  { hex: '#1f8a8a', onKey: '#ffffff', rgb: '31 138 138',  name: 'Tidal',   zh: '潮汐青' },
  { hex: '#2f8f5b', onKey: '#ffffff', rgb: '47 143 91',   name: 'Forest',  zh: '森野绿' },
  { hex: '#d9b54a', onKey: '#17140a', rgb: '217 181 74',  name: 'Cairn',   zh: '砂金黄' },
  { hex: '#b8361e', onKey: '#ffffff', rgb: '184 54 30',   name: 'Lava',    zh: '熔岩赤' },
  { hex: '#f2a23a', onKey: '#1a1204', rgb: '242 162 58',  name: 'Amber',   zh: '琥珀金' },
  { hex: '#4d6b8a', onKey: '#ffffff', rgb: '77 107 138',  name: 'Slate',   zh: '岩雾蓝' },
  { hex: '#2c2f45', onKey: '#ffffff', rgb: '44 47 69',    name: 'Night',   zh: '夜行靛' },
] as const;

export const DEFAULT_KEY_COLOR: KeyColor = KEY_COLORS[0];

const TAG_INDEX: Record<string, number> = {
  action: 1, arcade: 1, shooter: 1, runner: 1,
  puzzle: 7, logic: 7, trivia: 7, word: 7,
  simulation: 5, sim: 5, management: 5, tycoon: 5,
  multiplayer: 8, party: 8, coop: 8, pvp: 8,
  story: 2, narrative: 2, adventure: 0, rpg: 6,
  casual: 3, cozy: 3, farm: 3, idle: 3,
  racing: 4, sports: 9, strategy: 6, tower: 6,
  exploration: 10, platformer: 10, survival: 0,
  mystery: 11, horror: 11, rhythm: 1, card: 2,
};

const STORE_PREFIX = 'gcp.keycolor.';

function parseHex(hex?: string | null): [number, number, number] | null {
  if (!hex || typeof hex !== 'string') return null;
  const m = hex.trim().toLowerCase().match(/^#([0-9a-f]{6})$/);
  if (!m) return null;
  const s = m[1];
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}

/** Relative luminance of #111114, the dark text used on light key colours. */
const DARK_LUM = 0.0056;

export function keyColorFromHex(hex: string): KeyColor | null {
  const norm = hex.trim().toLowerCase();
  const preset = KEY_COLORS.find((c) => c.hex === norm);
  if (preset) return preset;
  const nums = parseHex(norm);
  if (!nums) return null;
  const lin = nums.map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  });
  const lum = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  // a creator's own colour gets whichever of white and near-black reads better on it (the higher contrast ratio),
  // which is the same as switching to dark text above a luminance of about 0.18
  const onWhite = 1.05 / (lum + 0.05), onDark = (lum + 0.05) / (DARK_LUM + 0.05);
  return {
    hex: norm,
    onKey: onDark > onWhite ? '#111114' : '#ffffff',
    rgb: nums.join(' '),
    name: norm,
    zh: norm,
  };
}

export function getStoredProjectKeyColor(key?: string | null): string | null {
  if (!key || typeof localStorage === 'undefined') return null;
  try { return localStorage.getItem(STORE_PREFIX + key); } catch { return null; }
}

export function setStoredProjectKeyColor(key: string, hex: string | null) {
  if (typeof localStorage === 'undefined') return;
  try {
    if (hex) localStorage.setItem(STORE_PREFIX + key, hex);
    else localStorage.removeItem(STORE_PREFIX + key);
  } catch { /* storage disabled */ }
}

function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Key Colours the creators chose, as the server lists them on game cards (slug or id -> #rrggbb). */
const chosen = new Map<string, string>();
/** Remember every `key_color` found on the objects of an API response (game cards carry slug, id and key_color). */
export function rememberKeyColors(data: unknown, depth = 0) {
  if (!data || typeof data !== 'object' || depth > 6) return;
  if (Array.isArray(data)) { for (const x of data) rememberKeyColors(x, depth + 1); return; }
  const o = data as Record<string, unknown>;
  if ('key_color' in o && (typeof o.slug === 'string' || typeof o.id === 'string')) {
    for (const k of [o.slug, o.id]) if (typeof k === 'string') { if (typeof o.key_color === 'string' && o.key_color) chosen.set(k, o.key_color); else chosen.delete(k); }
  }
  for (const v of Object.values(o)) if (v && typeof v === 'object') rememberKeyColors(v, depth + 1);
}
export function setChosenKeyColor(key: string, hex: string | null) { if (hex) chosen.set(key, hex); else chosen.delete(key); }

/** Deterministic, accessible Key Colour for any game slug, project id, tag, or user handle. */
export function keyColorFor(seed?: string | null, overrideHex?: string | null): KeyColor {
  if (overrideHex) {
    const parsed = keyColorFromHex(overrideHex);
    if (parsed) return parsed;
  }
  if (seed) {
    const stored = chosen.get(seed) || getStoredProjectKeyColor(seed);
    if (stored) {
      const parsed = keyColorFromHex(stored);
      if (parsed) return parsed;
    }
    const low = seed.trim().toLowerCase();
    if (low in TAG_INDEX) return KEY_COLORS[TAG_INDEX[low]];
    return KEY_COLORS[hashSeed(low) % KEY_COLORS.length];
  }
  return DEFAULT_KEY_COLOR;
}

/** Inline CSS custom properties `--key`, `--on-key`, `--key-rgb` for a game/category element. */
export function keyStyle(seed?: string | null, overrideHex?: string | null): CSSProperties {
  const c = keyColorFor(seed, overrideHex);
  return { '--key': c.hex, '--on-key': c.onKey, '--key-rgb': c.rgb } as CSSProperties;
}

/** Apply a Key Colour onto `:root` so `.pl-dock .pl-orb` and stage surfaces take it on. */
export function setDocumentKeyColor(kc: KeyColor | string | null) {
  if (typeof document === 'undefined') return;
  const c = !kc ? DEFAULT_KEY_COLOR : typeof kc === 'string' ? keyColorFor(kc) : kc;
  const st = document.documentElement.style;
  st.setProperty('--key', c.hex);
  st.setProperty('--on-key', c.onKey);
  st.setProperty('--key-rgb', c.rgb);
}

/** Sets --word-em on a display heading: the longest run of letters that cannot break (CJK can break anywhere),
 *  in em of the display face, so CSS can shrink the heading until that word fits its container on one line. */
/** For a cover drawn from the title alone (no cover image): the title's width in em (--title-len) and its longest word
 *  (--word-em), so the CSS can size it to fit three lines of the cover before it ends in an ellipsis. */
export function coverFit(text?: string | null): CSSProperties {
  let em = 0;
  for (const ch of String(text || '')) em += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? 1 : 0.6;
  return { ...wordFit(text), '--title-len': Math.max(4, em).toFixed(1) } as CSSProperties;
}
export function wordFit(text?: string | null): CSSProperties {
  const str = String(text || '');
  const longest = Math.max(4, ...str.split(/[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u).map((w) => [...w].length));
  // A short CJK title (up to six characters, about 1em each) reads best on one line; longer ones wrap anywhere.
  const cjk = Math.max(0, ...(str.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) || []).map((w) => Math.min([...w].length, 6)));
  return { '--word-em': Math.max(longest * 0.74, cjk * 1.02).toFixed(2) } as CSSProperties;
}

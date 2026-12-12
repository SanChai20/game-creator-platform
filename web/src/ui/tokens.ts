// HearthCade 2027 · "Key Colour" design tokens:
// - hearthcade.com (Play): No brand colour of its own; each game brings --key / --on-key / --key-rgb.
//   Hubot Sans (wide display) + Mona Sans (body) + JetBrains Mono (code). Neutral tone steps, no box borders.
// - creator.hearthcade.com (Creator) & admin.hearthcade.com (Admin): Quiet software in neutral tone steps,
//   Mona Sans + JetBrains Mono, single deep indigo accent (#3d4fd1 / night #5b69d6), 12px buttons, 256px sidebar.
// - ACP Workbench (data-workbench="1"): separate density, type and Studio Teal controls, with Creator's night surfaces.
// Plain data and strings only: imported by both the browser app and the Cloudflare Worker.

/** "r g b" of a #rrggbb colour, so CSS can use a token at any opacity: rgb(var(--accent-rgb) / .3). */
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');

/** HearthCade's mark, a glossy sphere per site (web/public/icons/mark-*.png, drawn by scripts/brand-icons.py): red for
 *  Play, blue for Creator, yellow for Admin. Used as a CSS background: `background: var(--brand-orb)`. */
export const brandSites = ['play', 'creator', 'admin'] as const;
export function brandOrbGradient(site: (typeof brandSites)[number]): string {
  return `url(/icons/mark-${site}.png) center / contain no-repeat`;
}

export interface Theme {
  paper: string; surface: string; sunk: string; rise: string; high?: string;
  text: string; text2: string; text3: string; edge: string;
  ink: string; ink2: string; ink3: string; onInk: string; onInk2: string; onInk3: string;
  accent: string; accentHi: string; accentLo: string; accentText: string; onAccent: string;
  good: string; bad: string; warn: string; info: string;
  onText?: string; focusRing?: string;
}

// ---- Play (hearthcade.com): Key Colour neutrals; action colour is ink itself ------------------
// --text-3 and --on-ink-3 (the faintest text: help, table heads, captions) reach 4.5:1 on every surface of their theme,
// fills included, in both sites' day and night themes.
export const day: Theme = {
  paper: '#ececef', surface: '#ffffff', rise: '#f6f6f8', sunk: '#e2e2e6', high: '#ffffff',
  text: '#111114', text2: '#54545e', text3: '#62626b', edge: '#111114',
  ink: '#111114', ink2: '#1c1c21', ink3: '#2a2a31', onInk: '#f6f6f8', onInk2: '#b6b6c0', onInk3: '#90909b',
  accent: '#111114', accentHi: '#2a2a31', accentLo: '#000000', accentText: '#111114', onAccent: '#ffffff',
  good: '#14804a', bad: '#d1341f', warn: '#a35a00', info: '#2459d6',
  onText: '#ffffff', focusRing: '#111114',
};

export const night: Theme = {
  paper: '#16161a', surface: '#1f1f24', rise: '#29292f', sunk: '#101013', high: '#34343b',
  text: '#f4f4f6', text2: '#a9a9b3', text3: '#9c9ca5', edge: '#f4f4f6',
  ink: '#f4f4f6', ink2: '#e6e6ea', ink3: '#d6d6dc', onInk: '#16161a', onInk2: '#4a4a55', onInk3: '#5d5d66',
  accent: '#f4f4f6', accentHi: '#ffffff', accentLo: '#d6d6dc', accentText: '#f4f4f6', onAccent: '#16161a',
  good: '#4fd08c', bad: '#ff6f5c', warn: '#f2b33d', info: '#79a6ff',
  onText: '#16161a', focusRing: '#f4f4f6',
};

// ---- Creator & Admin (creator.hearthcade.com & admin.hearthcade.com): Quiet software ----------
export const creatorDayTheme: Theme = {
  paper: '#f3f4f6', surface: '#ffffff', rise: '#fafafb', sunk: '#e9eaee', high: '#ffffff',
  text: '#15161a', text2: '#565b66', text3: '#646871', edge: '#15161a',
  ink: '#15161a', ink2: '#202127', ink3: '#2c2d34', onInk: '#f3f4f6', onInk2: '#b4b8c1', onInk3: '#90959e',
  // A deep, slightly desaturated indigo and quieter status tones: premium and restrained rather than electric.
  accent: '#3d4fd1', accentHi: '#3444b8', accentLo: '#2c3a9e', accentText: '#3a4bc4', onAccent: '#ffffff',
  good: '#1d7552', bad: '#bf3a2b', warn: '#94610f', info: '#4553b8',
  onText: '#ffffff', focusRing: '#3d4fd1',
};

export const creatorNightTheme: Theme = {
  paper: '#121316', surface: '#1b1c20', rise: '#222328', sunk: '#0c0d0f', high: '#2a2b31',
  text: '#edeef1', text2: '#a5a9b3', text3: '#9599a1', edge: '#edeef1',
  ink: '#edeef1', ink2: '#dcdde2', ink3: '#cbccd2', onInk: '#121316', onInk2: '#4b4f58', onInk3: '#53575f',
  // accent text leans blue (hue ~227), so it never reads as lilac on the dark panels; 8:1 on the surface
  accent: '#5b69d6', accentHi: '#6e7be0', accentLo: '#4c5ac4', accentText: '#9db0f5', onAccent: '#ffffff',
  good: '#62c193', bad: '#ec7d6e', warn: '#dcb05a', info: '#99a3ea',
  onText: '#121316', focusRing: '#7d89e4',
};

// ---- ACP Workbench ---------------------------------------------------------------------------
export const workbenchDayTheme: Theme = {
  paper: '#f4f5f2', surface: '#ffffff', sunk: '#e9ece6', rise: '#ffffff', high: '#ffffff',
  text: '#12151a', text2: '#4a515c', text3: '#626b78', edge: '#12151a',
  ink: '#111419', ink2: '#1b2028', ink3: '#272e3a', onInk: '#f3f5f7', onInk2: '#b7c0cc', onInk3: '#8893a4',
  accent: '#0b6e68', accentHi: '#128a83', accentLo: '#085651', accentText: '#09635e', onAccent: '#ffffff',
  good: '#0f7a52', bad: '#c8281e', warn: '#a8550a', info: '#1d5ea8',
  onText: '#ffffff', focusRing: '#0b6e68',
};

export const workbenchNightTheme: Theme = {
  ...creatorNightTheme,
  // Workbench's code and log surfaces stay dark in either theme.
  ink: creatorNightTheme.sunk, ink2: creatorNightTheme.paper, ink3: creatorNightTheme.rise,
  onInk: creatorNightTheme.text, onInk2: creatorNightTheme.text2, onInk3: creatorNightTheme.text3,
  accent: '#0f7e77', accentHi: '#1aa097', accentLo: '#0b655f', accentText: '#3ad6c9', onAccent: '#ffffff',
  good: '#38d49a', bad: '#ff6e63', warn: '#f5ad42', info: '#66a8ff',
  focusRing: '#3ad6c9',
};

/** Colours shared across scenes, charts and rarity marks (lilac is sky blue: strictly zero violet anywhere). */
export const hue = {
  cream: '#fff3e3', peach: '#ffb08a', flare: '#e8512a', wine: '#6b1e10',
  lilac: '#6fb7e8', plum: '#1d2433', gold: '#f2b23a', mint: '#3fbf86',
} as const;
export const creatorHue = {
  cream: '#eceefb', peach: '#9aa4e6', flare: '#3d4fd1', wine: '#1d2463',
  lilac: '#6fb7e8', plum: '#1d2433', gold: '#f2b23a', mint: '#3fbf86',
} as const;
export const creatorDay = {
  accent: creatorDayTheme.accent, accentHi: creatorDayTheme.accentHi, accentLo: creatorDayTheme.accentLo,
  accentText: creatorDayTheme.accentText, onAccent: creatorDayTheme.onAccent,
} as const;
export const creatorNight = {
  accent: creatorNightTheme.accent, accentHi: creatorNightTheme.accentHi, accentLo: creatorNightTheme.accentLo,
  accentText: creatorNightTheme.accentText, onAccent: creatorNightTheme.onAccent,
} as const;
// Admin follows Creator style completely
export const adminDay = creatorDay;
export const adminNight = creatorNight;

export const color = { ...day, ...hue, line: 'var(--line)', line2: 'var(--line-2)' } as const;

export const chart = {
  series: ['var(--accent)', 'var(--text)', hue.lilac, hue.peach, 'var(--good)', 'var(--text-3)'],
  grid: 'var(--line)', axis: 'var(--text-3)', label: 'var(--text-2)', empty: 'var(--sunk)',
} as const;

// Regional CJK stacks so Han and Hangul glyphs render cleanly beside Hubot Sans / Mona Sans / JetBrains Mono.
export const CJK = {
  zh: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC"',
  'zh-TW': '"PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC"',
  ja: '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Yu Gothic", Meiryo, "Noto Sans CJK JP", "Noto Sans JP", "Source Han Sans JP"',
  ko: '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans CJK KR", "Noto Sans KR", "Source Han Sans KR"',
} as const;
const sys = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI"';
const monoSys = 'ui-monospace, "SF Mono", Menlo, Consolas';

const makeStacks = (disp: string, body: string, mono: string, cjk: string, first: boolean) => ({
  display: first ? `"${disp}", ${cjk}, ${sys}, sans-serif` : `"${disp}", ${cjk}, ui-sans-serif, system-ui, sans-serif`,
  sans: first ? `"${body}", ${cjk}, ${sys}, sans-serif` : `"${body}", ${sys}, ${cjk}, sans-serif`,
  mono: `"${mono}", ${monoSys}, ${cjk}, monospace`,
});

const playStacks = (cjk: string, first: boolean) => makeStacks('Hubot Sans', 'Mona Sans', 'JetBrains Mono', cjk, first);
const creatorStacks = (cjk: string, first: boolean) => makeStacks('Mona Sans', 'Mona Sans', 'JetBrains Mono', cjk, first);
const wbStacks = (cjk: string, first: boolean) => makeStacks('Bricolage Grotesque', 'Geist', 'Geist Mono', cjk, first);

export const font = playStacks(CJK.zh, false);
const creatorFont = creatorStacks(CJK.zh, false);
const wbFont = wbStacks(CJK.zh, false);

const fontVars = (f: ReturnType<typeof makeStacks>) => `--font-display:${f.display};--font-sans:${f.sans};--font-mono:${f.mono}`;
const langPairs = [['zh-CN', CJK.zh], ['zh-TW', CJK['zh-TW']], ['ja', CJK.ja], ['ko', CJK.ko]] as const;

const creatorAdminSel = ':root[data-site="creator"]:not([data-workbench="1"]),:root[data-site="admin"]';
const creatorAdminNightSel = ':root[data-site="creator"]:not([data-workbench="1"])[data-theme="night"],:root[data-site="admin"][data-theme="night"]';

const LANG_FONTS_CSS =
  langPairs.map(([tag, cjk]) => `:root:lang(${tag}){--cjk:${cjk};${fontVars(playStacks(cjk, true))}}`).join('') +
  `:root:lang(zh-Hant),:root:lang(zh-HK){--cjk:${CJK['zh-TW']};${fontVars(playStacks(CJK['zh-TW'], true))}}` +
  langPairs.map(([tag, cjk]) => `:root[data-site="creator"]:not([data-workbench="1"]):lang(${tag}),:root[data-site="admin"]:lang(${tag}){--cjk:${cjk};${fontVars(creatorStacks(cjk, true))}}`).join('') +
  `:root[data-site="creator"]:not([data-workbench="1"]):lang(zh-Hant),:root[data-site="creator"]:not([data-workbench="1"]):lang(zh-HK),:root[data-site="admin"]:lang(zh-Hant),:root[data-site="admin"]:lang(zh-HK){--cjk:${CJK['zh-TW']};${fontVars(creatorStacks(CJK['zh-TW'], true))}}` +
  langPairs.map(([tag, cjk]) => `:root[data-workbench="1"]:lang(${tag}){${fontVars(wbStacks(cjk, true))}}`).join('') +
  `:root[data-workbench="1"]:lang(zh-Hant),:root[data-workbench="1"]:lang(zh-HK){${fontVars(wbStacks(CJK['zh-TW'], true))}}`;

export const size = {
  xs: '12px', sm: '13px', md: '15px', lg: '17px', xl: '21px', '2xl': '28px',
  '3xl': 'clamp(30px, 3.2vw, 44px)', '4xl': 'clamp(40px, 5.6vw, 76px)',
  '5xl': 'clamp(52px, 8.4vw, 128px)', '6xl': 'clamp(64px, 12vw, 184px)',
} as const;

export const space = {
  1: '4px', 2: '8px', 3: '12px', 4: '16px', 5: '20px', 6: '24px',
  7: '32px', 8: '40px', 9: '56px', 10: '80px', 11: '120px', 12: '160px',
} as const;

export const radius = {
  xs: '8px', sm: '12px', md: '16px', lg: '22px', xl: '28px', '2xl': '36px', pill: '999px',
} as const;

export const motion = {
  ease: 'cubic-bezier(.2, .8, .2, 1)',
  enter: 'cubic-bezier(.16, 1, .3, 1)',
  drawer: 'cubic-bezier(.32, .72, 0, 1)',
  spring: 'cubic-bezier(.34, 1.4, .64, 1)',
  fast: '140ms', base: '220ms', slow: '420ms',
} as const;

export const layout = {
  wrap: '1440px',
  gutter: 'max(clamp(16px, 4vw, 56px), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))',
  nav: '72px',
  dock: '68px',
} as const;

export const z = { nav: 50, sticky: 20, modal: 120, toast: 200 } as const;

export const shadow = {
  1: '0 1px 2px rgb(17 17 20 / .06)',
  2: '0 10px 30px -12px rgb(17 17 20 / .22)',
  3: '0 24px 60px -20px rgb(17 17 20 / .35), 0 2px 6px rgb(17 17 20 / .06)',
} as const;

const kebab = (k: string) => k.replace(/[A-Z0-9]/g, (m) => '-' + m.toLowerCase());
const RGB_KEYS = ['paper', 'surface', 'text', 'ink', 'onInk', 'accent', 'good', 'bad', 'warn', 'info'] as const;

const playThemeVars = (t: Theme, dark: boolean) => ({
  ...Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined).map(([k, v]) => [kebab(k), v!])),
  ...Object.fromEntries(RGB_KEYS.map((k) => [kebab(k) + '-rgb', rgb(t[k])])),
  line: 'rgb(var(--text-rgb) / .08)',
  'line-2': 'rgb(var(--text-rgb) / .14)',
  'line-3': 'rgb(var(--text-rgb) / .28)',
  'accent-wash': 'rgb(var(--text-rgb) / .06)',
  fill: 'rgb(var(--text-rgb) / .06)',
  'fill-2': 'rgb(var(--text-rgb) / .1)',
  'fill-3': 'rgb(var(--text-rgb) / .16)',
  'shadow-1': dark ? '0 1px 2px rgb(0 0 0 / .4)' : shadow[1],
  'shadow-2': dark ? '0 14px 36px -12px rgb(0 0 0 / .7)' : shadow[2],
  'shadow-3': dark ? '0 30px 70px -20px rgb(0 0 0 / .85), 0 2px 8px rgb(0 0 0 / .4)' : shadow[3],
});

const creatorThemeVars = (t: Theme, dark: boolean) => ({
  ...Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined).map(([k, v]) => [kebab(k), v!])),
  ...Object.fromEntries(RGB_KEYS.map((k) => [kebab(k) + '-rgb', rgb(t[k])])),
  line: 'rgb(var(--text-rgb) / .07)',
  'line-2': 'rgb(var(--text-rgb) / .12)',
  'line-3': 'rgb(var(--text-rgb) / .24)',
  fill: 'rgb(var(--text-rgb) / .055)',
  'fill-2': 'rgb(var(--text-rgb) / .09)',
  'fill-3': 'rgb(var(--text-rgb) / .14)',
  'accent-wash': `rgb(${rgb(t.accent)} / ${dark ? '.16' : '.09'})`,
  'focus-ring': 'var(--accent)',
  'shadow-1': dark ? '0 1px 2px rgb(0 0 0 / .4)' : shadow[1],
  'shadow-2': dark ? '0 14px 36px -12px rgb(0 0 0 / .7)' : shadow[2],
  'shadow-3': dark ? '0 30px 70px -20px rgb(0 0 0 / .85), 0 2px 8px rgb(0 0 0 / .4)' : shadow[3],
});

const wbThemeVars = (t: Theme, dark: boolean) => ({
  ...Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined).map(([k, v]) => [kebab(k), v!])),
  ...Object.fromEntries(RGB_KEYS.map((k) => [kebab(k) + '-rgb', rgb(t[k])])),
  line: `rgb(${rgb(t.text)} / .11)`,
  'line-2': `rgb(${rgb(t.text)} / ${dark ? '.2' : '.19'})`,
  'line-3': `rgb(${rgb(t.text)} / ${dark ? '.34' : '.32'})`,
  'accent-wash': `rgb(${rgb(t.accent)} / ${dark ? '.16' : '.09'})`,
  fill: `rgb(${rgb(t.text)} / .06)`,
  'fill-2': `rgb(${rgb(t.text)} / .1)`,
  'fill-3': `rgb(${rgb(t.text)} / .16)`,
  'shadow-1': dark ? 'inset 0 1px 0 rgb(255 255 255 / .05), 0 2px 10px -2px rgb(0 0 0 / .55)' : '0 1px 2px rgb(10 13 20 / .05), 0 4px 12px -4px rgb(10 13 20 / .07)',
  'shadow-2': dark ? 'inset 0 1px 0 rgb(255 255 255 / .06), 0 16px 36px -14px rgb(0 0 0 / .78)' : '0 2px 6px rgb(10 13 20 / .07), 0 16px 36px -14px rgb(10 13 20 / .2)',
  'shadow-3': dark ? 'inset 0 1px 0 rgb(255 255 255 / .08), 0 28px 64px -18px rgb(0 0 0 / .9)' : '0 8px 20px rgb(10 13 20 / .1), 0 28px 64px -18px rgb(10 13 20 / .32)',
});

const shared: Record<string, string | number> = {
  cjk: CJK.zh,
  'brand-orb': brandOrbGradient('play'),
  // the platform's own mark, the same on every site: the splash players see when a game loads
  'brand-orb-play': brandOrbGradient('play'),
  ...Object.fromEntries(Object.entries(hue).map(([k, v]) => ['c-' + k, v])),
  'font-display': font.display, 'font-sans': font.sans, 'font-mono': font.mono,
  'wdth-display': '125%',
  'fw-text': 430, 'fw-medium': 540, 'fw-strong': 650, 'fw-heavy': 800, 'fw-black': 900,
  ...Object.fromEntries(Object.entries(size).map(([k, v]) => ['fs-' + k, v])),
  ...Object.fromEntries(Object.entries(space).map(([k, v]) => ['sp-' + k, v])),
  ...Object.fromEntries(Object.entries(radius).map(([k, v]) => ['r-' + k, v])),
  ease: motion.ease, 'ease-enter': motion.enter, 'ease-drawer': motion.drawer, 'ease-spring': motion.spring,
  'dur-fast': motion.fast, dur: motion.base, 'dur-slow': motion.slow,
  wrap: layout.wrap, gut: layout.gutter, 'nav-h': layout.nav, 'dock-h': layout.dock,
  'z-nav': z.nav, 'z-sticky': z.sticky, 'z-modal': z.modal, 'z-toast': z.toast,
  // Default key colour (overridden per game/stage/category)
  key: '#e8512a', 'on-key': '#ffffff', 'key-rgb': '232 81 42',
  // Play density tokens
  'fs-base': '16px', 'btn-h': '56px', 'btn-h-sm': '44px', 'btn-h-lg': '68px',
  'ctrl-h': '52px', 'row-h': '64px', 'card-pad': 'clamp(24px, 2.6vw, 32px)',
  'section-gap': 'clamp(56px, 6vw, 96px)',
  // One spacing scale: column gutter, caption-row gap, and head-to-content gap
  'grid-gap': 'clamp(16px, 1.8vw, 24px)', 'grid-row-gap': 'clamp(32px, 3.2vw, 48px)', 'sec-inner': '32px',
  'r-card': 'var(--r-lg)', 'r-btn': 'var(--r-pill)', 'r-ctrl': 'var(--r-md)',
};

const creatorDensity: Record<string, string | number> = {
  ...Object.fromEntries(Object.entries(creatorHue).map(([k, v]) => ['c-' + k, v])),
  'font-display': creatorFont.display, 'font-sans': creatorFont.sans, 'font-mono': creatorFont.mono,
  'wdth-display': '100%',
  'fs-base': '15px', 'btn-h': '44px', 'btn-h-sm': '36px', 'btn-h-lg': '52px',
  'ctrl-h': '44px', 'row-h': '56px', 'card-pad': '28px', 'section-gap': '48px',
  'grid-gap': '20px', 'grid-row-gap': '28px', 'sec-inner': '20px',
  'r-card': 'var(--r-md)', 'r-btn': '12px', 'r-ctrl': '12px',
  'nav-h': '64px', 'side-w': '256px',
};

// Legacy Workbench tokens (100% preserved when data-workbench="1")
const wbLegacyShared: Record<string, string | number> = {
  'font-display': wbFont.display, 'font-sans': wbFont.sans, 'font-mono': wbFont.mono,
  'wdth-display': '82%',
  'display-weight': 700, 'display-stretch': '82%', 'display-tracking': '-0.02em', 'display-tracking-xl': '-0.025em',
  // compact everywhere in the workbench (sanchai, 2026-12-07): editor-sized type, rows and controls
  'fs-base': '13px', 'fs-xs': '11px', 'fs-sm': '12px', 'fs-md': '13px', 'fs-lg': '15px', 'fs-xl': '17px', 'fs-2xl': '21px',
  'sp-1': '4px', 'sp-2': '6px', 'sp-3': '10px', 'sp-4': '12px', 'sp-5': '16px', 'sp-6': '24px', 'sp-7': '32px', 'sp-8': '48px', 'sp-9': '64px', 'sp-10': '96px', 'sp-11': '112px',
  // crisp corners, like an editor (sanchai, 2026-12-07): no pill-round buttons in the workbench
  'r-xs': '3px', 'r-sm': '4px', 'r-md': '6px', 'r-lg': '6px', 'r-xl': '8px', 'r-2xl': '8px', 'r-card': '6px', 'r-btn': '4px', 'r-ctrl': '4px', 'r-pill': '4px',
  'btn-h': '30px', 'btn-h-sm': '26px', 'btn-h-lg': '36px', 'ctrl-h': '30px', 'row-h': '32px', 'card-pad': '14px', 'section-gap': '24px',
  'grid-gap': '10px', 'grid-row-gap': '16px', 'sec-inner': '10px',
  ease: 'cubic-bezier(0.23, 1, 0.32, 1)', 'dur-fast': '150ms', dur: '220ms', 'dur-slow': '360ms',
  wrap: '1320px', 'nav-h': '74px',
};

const decl = (o: Record<string, string | number>) => Object.entries(o).map(([k, v]) => `--${k}:${v}`).join(';');

const wbInkVars = (t: Theme, accentSrc: Theme) => decl({
  surface: t.ink2, sunk: 'rgb(0 0 0 / .32)', rise: t.ink3, text: t.onInk, 'text-2': t.onInk2, 'text-3': t.onInk3, edge: t.onInk, 'text-rgb': rgb(t.onInk),
  line: `rgb(${rgb(t.onInk)} / .12)`, 'line-2': `rgb(${rgb(t.onInk)} / .22)`, 'line-3': `rgb(${rgb(t.onInk)} / .36)`,
  accent: accentSrc.accent, 'accent-hi': accentSrc.accentHi, 'accent-lo': accentSrc.accentLo,
  'accent-text': accentSrc.accentText, 'on-accent': accentSrc.onAccent,
  'accent-wash': `rgb(${rgb(accentSrc.accent)} / .18)`, 'accent-rgb': rgb(accentSrc.accent),
  good: accentSrc.good, bad: accentSrc.bad, warn: accentSrc.warn, info: accentSrc.info,
  'good-rgb': rgb(accentSrc.good), 'bad-rgb': rgb(accentSrc.bad), 'warn-rgb': rgb(accentSrc.warn), 'info-rgb': rgb(accentSrc.info),
});

const face = (family: string, file: string, weights: string, extra = '') =>
  `@font-face{font-family:"${family}";font-style:normal;font-display:swap;font-weight:${weights};${extra}src:url(/fonts/${file}) format("woff2-variations"),url(/fonts/${file}) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2190-2199,U+2212,U+2215,U+FEFF,U+FFFD}`;

const KEY_INK_CSS =
  '.ink{--surface:var(--ink-2);--rise:var(--ink-3);--sunk:rgb(0 0 0 / .14);' +
  '--text:var(--on-ink);--text-2:var(--on-ink-2);--text-3:var(--on-ink-3);--text-rgb:var(--on-ink-rgb);' +
  '--line:rgb(var(--on-ink-rgb) / .12);--line-2:rgb(var(--on-ink-rgb) / .2);--line-3:rgb(var(--on-ink-rgb) / .32);' +
  '--fill:rgb(var(--on-ink-rgb) / .1);--fill-2:rgb(var(--on-ink-rgb) / .16);--fill-3:rgb(var(--on-ink-rgb) / .22);' +
  '--accent:var(--on-ink);--accent-text:var(--on-ink);--on-accent:var(--ink);--on-text:var(--ink);' +
  '--focus-ring:var(--on-ink);background:var(--ink);color:var(--on-ink)}';

/** Every token as a CSS custom property, for Play, Creator, Admin (Creator style), and the untouched ACP Workbench. */
export const TOKENS_CSS =
  // Self-hosted Key Colour fonts (Hubot Sans, Mona Sans, JetBrains Mono — DESIGN.md)
  face('Hubot Sans', 'hubot-sans-latin.woff2', '200 900', 'font-stretch:75% 125%;') +
  face('Mona Sans', 'mona-sans-latin.woff2', '200 900', 'font-stretch:75% 125%;') +
  face('JetBrains Mono', 'jetbrains-mono-latin.woff2', '400 700') +
  // Self-hosted legacy fonts retained for the untouched ACP Workbench
  face('Bricolage Grotesque', 'bricolage-grotesque-latin.woff2', '200 800', 'font-stretch:75% 100%;') +
  face('Geist', 'geist-latin.woff2', '100 900') +
  face('Geist Mono', 'geist-mono-latin.woff2', '100 900') +
  // Play (default root)
  `:root{color-scheme:light;${decl(shared)};${decl(playThemeVars(day, false))}}` +
  `:root[data-theme="night"]{color-scheme:dark;${decl(playThemeVars(night, true))}}` +
  // Creator & Admin (quiet software, light-first neutral tone steps, blue accent)
  `${creatorAdminSel}{color-scheme:light;${decl(creatorDensity)};${decl(creatorThemeVars(creatorDayTheme, false))}}` +
  `${creatorAdminNightSel}{color-scheme:dark;${decl(creatorDensity)};${decl(creatorThemeVars(creatorNightTheme, true))}}` +
  `:root[data-site="creator"]:not([data-workbench="1"]){--brand-orb:${brandOrbGradient('creator')}}` +
  `:root[data-site="admin"]{--brand-orb:${brandOrbGradient('admin')}}` +
  // Inverse ink block
  KEY_INK_CSS +
  // Workbench keeps its own layout and status colors.
  `:root[data-workbench="1"]{color-scheme:light;${decl(wbLegacyShared)};${decl(wbThemeVars(workbenchDayTheme, false))}}` +
  `:root[data-workbench="1"][data-theme="night"]{color-scheme:dark;${decl(wbLegacyShared)};${decl(wbThemeVars(workbenchNightTheme, true))}}` +
  `:root[data-workbench="1"] .ink{${wbInkVars(workbenchDayTheme, workbenchNightTheme)}}` +
  `:root[data-workbench="1"][data-theme="night"] .ink{${wbInkVars(workbenchNightTheme, workbenchNightTheme)}}` +
  LANG_FONTS_CSS +
  `@media (prefers-reduced-motion:reduce){:root{--dur-fast:0ms;--dur:0ms;--dur-slow:0ms}}`;

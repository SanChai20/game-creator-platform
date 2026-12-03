// Design tokens (Taste Skill 2.5.1):
// - hearthcade.com (Play · gaming): "blue-black-cornflower" (Night & Sky Blue) + Anybody / Onest / Martian Mono + soft architectural radius + solid buttons.
// - creator.hearthcade.com (Creator · software): "white-link-blue" (Sheet & Biro) + Instrument Sans / DM Mono + sharp devtool radius + pill buttons.
// - ACP Workbench (data-workbench="1"): exact legacy Mineral Alabaster / Obsidian Console + Studio Teal + Bricolage/Geist tokens preserved untouched.
// Plain data and strings only: imported by both the browser app and the Cloudflare Worker.

/** "r, g, b" of a #rrggbb colour, so CSS can use a token at any opacity: rgb(var(--accent-rgb) / .3). */
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');

export interface Theme {
  paper: string; surface: string; sunk: string; rise: string;
  text: string; text2: string; text3: string; edge: string;
  ink: string; ink2: string; ink3: string; onInk: string; onInk2: string; onInk3: string;
  accent: string; accentHi: string; accentLo: string; accentText: string; onAccent: string;
  good: string; bad: string; warn: string; info: string;
}

// ---- Play (hearthcade.com): Taste Skill `blue-black-cornflower` (Night & Sky Blue) ------------
export const night: Theme = {
  paper: '#0a0d14', surface: '#131824', sunk: '#06080d', rise: '#1b2233',
  text: '#e9edf3', text2: '#b3bccb', text3: '#8891a1', edge: '#e9edf3',
  ink: '#05070c', ink2: '#111622', ink3: '#1c2436', onInk: '#e9edf3', onInk2: '#b3bccb', onInk3: '#8891a1',
  accent: '#5ab9fc', accentHi: '#87ceff', accentLo: '#359ce8', accentText: '#5ab9fc', onAccent: '#0a0d14',
  good: '#3ad99c', bad: '#ff6c63', warn: '#f5b342', info: '#5ab9fc',
};

export const day: Theme = {
  // Play Daylight mode: crisp blueprint ice paper paired with deep midnight cobalt
  paper: '#eef3fa', surface: '#ffffff', sunk: '#e0e8f4', rise: '#ffffff',
  text: '#0a0d14', text2: '#3a4559', text3: '#576378', edge: '#0a0d14',
  ink: '#0a0d14', ink2: '#131824', ink3: '#1d2536', onInk: '#e9edf3', onInk2: '#b3bccb', onInk3: '#8891a1',
  accent: '#0f52cc', accentHi: '#276ae4', accentLo: '#0b3ea0', accentText: '#0d47b5', onAccent: '#ffffff',
  good: '#0c7a52', bad: '#c8281e', warn: '#a8550a', info: '#0f52cc',
};

// ---- Creator (creator.hearthcade.com): Taste Skill `white-link-blue` (Sheet & Biro) -----------
export const creatorDayTheme: Theme = {
  paper: '#ffffff', surface: '#f4f4f4', sunk: '#ebebeb', rise: '#ffffff',
  text: '#111111', text2: '#444444', text3: '#6b6b6b', edge: '#111111',
  ink: '#111111', ink2: '#1b1b1e', ink3: '#26262b', onInk: '#ffffff', onInk2: '#c2c5cc', onInk3: '#8f949e',
  accent: '#1a4be0', accentHi: '#3464f2', accentLo: '#133ab3', accentText: '#1743c9', onAccent: '#ffffff',
  good: '#0f7a52', bad: '#c8281e', warn: '#a8550a', info: '#1a4be0',
};

export const creatorNightTheme: Theme = {
  paper: '#0b0d12', surface: '#13161f', sunk: '#07090d', rise: '#1c202d',
  text: '#f2f4f8', text2: '#b2b8c6', text3: '#858c9c', edge: '#f2f4f8',
  ink: '#06070a', ink2: '#10131b', ink3: '#191e2b', onInk: '#f2f4f8', onInk2: '#b2b8c6', onInk3: '#858c9c',
  accent: '#2f64f2', accentHi: '#4e7eff', accentLo: '#204fd0', accentText: '#78a5ff', onAccent: '#ffffff',
  good: '#38d49a', bad: '#ff6e63', warn: '#f5ad42', info: '#78a5ff',
};

// ---- Legacy ACP Workbench Shield (100% untouched original Workbench palette) ------------------
export const workbenchDayTheme: Theme = {
  paper: '#f4f5f2', surface: '#ffffff', sunk: '#e9ece6', rise: '#ffffff',
  text: '#12151a', text2: '#4a515c', text3: '#626b78', edge: '#12151a',
  ink: '#111419', ink2: '#1b2028', ink3: '#272e3a', onInk: '#f3f5f7', onInk2: '#b7c0cc', onInk3: '#8893a4',
  accent: '#0b6e68', accentHi: '#128a83', accentLo: '#085651', accentText: '#09635e', onAccent: '#ffffff',
  good: '#0f7a52', bad: '#c8281e', warn: '#a8550a', info: '#1d5ea8',
};

export const workbenchNightTheme: Theme = {
  paper: '#0e1116', surface: '#161b23', sunk: '#090c10', rise: '#1e2530',
  text: '#f2f5f8', text2: '#b0b9c6', text3: '#838e9e', edge: '#f2f5f8',
  ink: '#080a0e', ink2: '#131820', ink3: '#1f2632', onInk: '#f2f5f8', onInk2: '#b0b9c6', onInk3: '#838e9e',
  accent: '#0f7e77', accentHi: '#1aa097', accentLo: '#0b655f', accentText: '#3ad6c9', onAccent: '#ffffff',
  good: '#38d49a', bad: '#ff6e63', warn: '#f5ad42', info: '#66a8ff',
};

/** Colours shared across scenes, charts and rarity marks (strictly zero violet/lavender). */
export const hue = { cream: '#e8f5ff', peach: '#87ceff', flare: '#5ab9fc', wine: '#13315c', lilac: '#3b82f6', plum: '#0a1426', gold: '#e5a41c', mint: '#3ad99c' } as const;
export const creatorHue = { cream: '#e8efff', peach: '#7da2ff', flare: '#1a4be0', wine: '#0c236b', lilac: '#4d7cff', plum: '#0b1224', gold: '#e09b18', mint: '#28c089' } as const;
export const creatorDay = { accent: creatorDayTheme.accent, accentHi: creatorDayTheme.accentHi, accentLo: creatorDayTheme.accentLo, accentText: creatorDayTheme.accentText, onAccent: creatorDayTheme.onAccent } as const;
export const creatorNight = { accent: creatorNightTheme.accent, accentHi: creatorNightTheme.accentHi, accentLo: creatorNightTheme.accentLo, accentText: creatorNightTheme.accentText, onAccent: creatorNightTheme.onAccent } as const;
export const adminDay = { accent: '#b45309', accentHi: '#d97706', accentLo: '#92400e', accentText: '#92400e', onAccent: '#ffffff' } as const;
export const adminNight = { accent: '#d97706', accentHi: '#fbbf24', accentLo: '#b45309', accentText: '#fbbf24', onAccent: '#0e1116' } as const;

export const color = { ...day, ...hue, line: 'var(--line)', line2: 'var(--line-2)' } as const;

export const chart = {
  series: ['var(--accent)', 'var(--text)', hue.lilac, hue.peach, 'var(--good)', 'var(--text-3)'],
  grid: 'var(--line)', axis: 'var(--text-3)', label: 'var(--text-2)', empty: 'var(--sunk)',
} as const;

// Regional CJK stacks so Han and Hangul glyphs render cleanly beside the Taste Skill Latin display/UI faces.
export const CJK = {
  zh: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC"',
  'zh-TW': '"PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC"',
  ja: '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Yu Gothic", Meiryo, "Noto Sans CJK JP", "Noto Sans JP", "Source Han Sans JP"',
  ko: '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans CJK KR", "Noto Sans KR", "Source Han Sans KR"',
} as const;
const sys = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue"';
const monoSys = 'ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas';

const makeStacks = (disp: string, body: string, mono: string, cjk: string, first: boolean) => ({
  display: first ? `"${disp}", ${cjk}, ${sys}, sans-serif` : `"${disp}", ${sys}, ${cjk}, sans-serif`,
  sans: first ? `"${body}", ${cjk}, ${sys}, sans-serif` : `"${body}", ${sys}, ${cjk}, sans-serif`,
  mono: `"${mono}", ${monoSys}, ${cjk}, monospace`,
});

const playStacks = (cjk: string, first: boolean) => makeStacks('Anybody', 'Onest', 'Martian Mono', cjk, first);
const creatorStacks = (cjk: string, first: boolean) => makeStacks('Instrument Sans', 'Instrument Sans', 'DM Mono', cjk, first);
const wbStacks = (cjk: string, first: boolean) => makeStacks('Bricolage Grotesque', 'Geist', 'Geist Mono', cjk, first);

export const font = playStacks(CJK.zh, false);
const creatorFont = creatorStacks(CJK.zh, false);
const wbFont = wbStacks(CJK.zh, false);

const fontVars = (f: ReturnType<typeof makeStacks>) => `--font-display:${f.display};--font-sans:${f.sans};--font-mono:${f.mono}`;
const langPairs = [['zh-CN', CJK.zh], ['zh-TW', CJK['zh-TW']], ['ja', CJK.ja], ['ko', CJK.ko]] as const;

const LANG_FONTS_CSS =
  langPairs.map(([tag, cjk]) => `:root:lang(${tag}){${fontVars(playStacks(cjk, true))}}`).join('') +
  `:root:lang(zh-Hant),:root:lang(zh-HK){${fontVars(playStacks(CJK['zh-TW'], true))}}` +
  langPairs.map(([tag, cjk]) => `:root[data-site="creator"]:not([data-workbench="1"]):lang(${tag}){${fontVars(creatorStacks(cjk, true))}}`).join('') +
  `:root[data-site="creator"]:not([data-workbench="1"]):lang(zh-Hant),:root[data-site="creator"]:not([data-workbench="1"]):lang(zh-HK){${fontVars(creatorStacks(CJK['zh-TW'], true))}}` +
  langPairs.map(([tag, cjk]) => `:root[data-workbench="1"]:lang(${tag}){${fontVars(wbStacks(cjk, true))}}`).join('') +
  `:root[data-workbench="1"]:lang(zh-Hant),:root[data-workbench="1"]:lang(zh-HK){${fontVars(wbStacks(CJK['zh-TW'], true))}}`;

export const size = {
  xs: '12px', sm: '13.5px', md: '15.5px', lg: '18px', xl: '21px', '2xl': '28px',
  '3xl': 'clamp(28px, 3vw, 44px)', '4xl': 'clamp(38px, 5vw, 68px)', '5xl': 'clamp(44px, 7.2vw, 96px)',
} as const;

export const space = { 1: '4px', 2: '8px', 3: '12px', 4: '16px', 5: '24px', 6: '32px', 7: '48px', 8: '64px', 9: '96px', 10: '128px', 11: '144px' } as const;
// Play default ("soft" architectural radius from Taste Skill)
export const radius = { xs: '4px', sm: '6px', md: '10px', lg: '14px', xl: '14px', '2xl': '16px', pill: '999px' } as const;
export const motion = { ease: 'cubic-bezier(0.2, 0.8, 0.2, 1)', enter: 'cubic-bezier(0.22, 1, 0.36, 1)', drawer: 'cubic-bezier(0.32, 0.72, 0, 1)', fast: '150ms', base: '200ms', slow: '360ms' } as const;
export const layout = { wrap: '1280px', gutter: 'max(clamp(20px, 5.5vw, 80px), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))', nav: '72px' } as const;
export const z = { nav: 50, sticky: 20, modal: 120, toast: 200 } as const;
export const shadow = {
  1: '0 1px 2px rgb(10 13 20 / .05), 0 4px 12px -4px rgb(10 13 20 / .07)',
  2: '0 2px 6px rgb(10 13 20 / .07), 0 16px 36px -14px rgb(10 13 20 / .2)',
  3: '0 8px 20px rgb(10 13 20 / .1), 0 28px 64px -18px rgb(10 13 20 / .32)',
} as const;

const kebab = (k: string) => k.replace(/[A-Z0-9]/g, (m) => '-' + m.toLowerCase());
const RGB_KEYS = ['paper', 'surface', 'text', 'ink', 'onInk', 'accent', 'good', 'bad', 'warn', 'info'] as const;
const themeVars = (t: Theme, dark: boolean) => ({
  ...Object.fromEntries(Object.entries(t).map(([k, v]) => [kebab(k), v])),
  ...Object.fromEntries(RGB_KEYS.map((k) => [kebab(k) + '-rgb', rgb(t[k])])),
  line: `rgb(${rgb(t.text)} / ${dark ? 0.11 : 0.11})`,
  'line-2': `rgb(${rgb(t.text)} / ${dark ? 0.2 : 0.19})`,
  'line-3': `rgb(${rgb(t.text)} / ${dark ? 0.34 : 0.32})`,
  'accent-wash': `rgb(${rgb(t.accent)} / ${dark ? 0.16 : 0.09})`,
  'shadow-1': dark ? 'inset 0 1px 0 rgb(255 255 255 / .05), 0 2px 10px -2px rgb(0 0 0 / .55)' : shadow[1],
  'shadow-2': dark ? 'inset 0 1px 0 rgb(255 255 255 / .06), 0 16px 36px -14px rgb(0 0 0 / .78)' : shadow[2],
  'shadow-3': dark ? 'inset 0 1px 0 rgb(255 255 255 / .08), 0 28px 64px -18px rgb(0 0 0 / .9)' : shadow[3],
});

const shared: Record<string, string | number> = {
  ...Object.fromEntries(Object.entries(hue).map(([k, v]) => ['c-' + k, v])),
  'font-display': font.display, 'font-sans': font.sans, 'font-mono': font.mono,
  'display-weight': 500, 'display-stretch': '112%', 'display-tracking': '-0.025em', 'display-tracking-xl': '-0.032em',
  ...Object.fromEntries(Object.entries(size).map(([k, v]) => ['fs-' + k, v])),
  ...Object.fromEntries(Object.entries(space).map(([k, v]) => ['sp-' + k, v])),
  ...Object.fromEntries(Object.entries(radius).map(([k, v]) => ['r-' + k, v])),
  'r-card': '14px', 'r-btn': '6px',
  // Lit Sky statement ground for Play closing band (`footer-statement`)
  'ground-bg': '#c6d3df', 'ground-surface': '#d6e0e9', 'ground-ink': '#0a0d14', 'ground-muted': '#354352', 'ground-accent': '#0f52cc',
  ease: motion.ease, 'ease-enter': motion.enter, 'ease-drawer': motion.drawer, 'dur-fast': motion.fast, dur: motion.base, 'dur-slow': motion.slow,
  wrap: layout.wrap, gut: layout.gutter, 'nav-h': layout.nav,
  'z-nav': z.nav, 'z-sticky': z.sticky, 'z-modal': z.modal, 'z-toast': z.toast,
};

const decl = (o: Record<string, string | number>) => Object.entries(o).map(([k, v]) => `--${k}:${v}`).join(';');

const inkVars = (t: Theme, accentSrc: Theme) => decl({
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

const siteAccentVars = (
  a: { accent: string; accentHi: string; accentLo: string; accentText: string; onAccent: string },
  dark: boolean,
  siteHue?: Record<string, string>,
) => ({
  accent: a.accent,
  'accent-hi': a.accentHi,
  'accent-lo': a.accentLo,
  'accent-text': a.accentText,
  'on-accent': a.onAccent,
  'accent-rgb': rgb(a.accent),
  'accent-wash': `rgb(${rgb(a.accent)} / ${dark ? 0.18 : 0.09})`,
  ...(siteHue ? Object.fromEntries(Object.entries(siteHue).map(([k, v]) => ['c-' + k, v])) : {}),
});

// Creator sharp geometry + Instrument Sans + DM Mono + white-link-blue tokens
const creatorBaseExtra: Record<string, string | number> = {
  ...Object.fromEntries(Object.entries(creatorHue).map(([k, v]) => ['c-' + k, v])),
  'font-display': creatorFont.display, 'font-sans': creatorFont.sans, 'font-mono': creatorFont.mono,
  'display-weight': 500, 'display-stretch': '96%', 'display-tracking': '-0.028em', 'display-tracking-xl': '-0.036em',
  'r-xs': '3px', 'r-sm': '4px', 'r-md': '6px', 'r-lg': '8px', 'r-xl': '8px', 'r-2xl': '10px', 'r-card': '8px', 'r-btn': '999px',
  // Lit painting ground behind Creator hero app-frame
  'ground-bg': '#79a8d6', 'ground-surface': '#a6c4e2', 'ground-ink': '#111111', 'ground-muted': '#273949', 'ground-accent': '#1a4be0',
};

// Legacy Workbench tokens (100% preserved when data-workbench="1")
const wbLegacyShared: Record<string, string | number> = {
  'font-display': wbFont.display, 'font-sans': wbFont.sans, 'font-mono': wbFont.mono,
  'display-weight': 700, 'display-stretch': '82%', 'display-tracking': '-0.02em', 'display-tracking-xl': '-0.025em',
  'fs-xs': '12px', 'fs-sm': '13px', 'fs-md': '15px', 'fs-lg': '17px', 'fs-xl': '20px', 'fs-2xl': '26px',
  'r-xs': '6px', 'r-sm': '8px', 'r-md': '12px', 'r-lg': '16px', 'r-xl': '18px', 'r-2xl': '24px', 'r-card': '18px', 'r-btn': '999px',
  ease: 'cubic-bezier(0.23, 1, 0.32, 1)', 'dur-fast': '150ms', dur: '220ms', 'dur-slow': '360ms',
  wrap: '1320px', 'nav-h': '74px',
};

/** Every token as a CSS custom property, for Play, Creator, Admin, and the untouched ACP Workbench. */
export const TOKENS_CSS =
  // Self-hosted legacy fonts retained for Workbench & Worker consent pages
  face('Bricolage Grotesque', 'bricolage-grotesque-latin.woff2', '200 800', 'font-stretch:75% 100%;') +
  face('Geist', 'geist-latin.woff2', '100 900') +
  face('Geist Mono', 'geist-mono-latin.woff2', '100 900') +
  // Play (default root)
  `:root{color-scheme:light;${decl(shared)};${decl(themeVars(day, false))}}` +
  `:root[data-theme="night"]{color-scheme:dark;${decl(themeVars(night, true))}}` +
  `.ink{${inkVars(day, night)}}:root[data-theme="night"] .ink{${inkVars(night, night)}}` +
  // Creator (`white-link-blue` + sharp + Instrument Sans / DM Mono)
  `:root[data-site="creator"]:not([data-workbench="1"]){color-scheme:light;${decl(creatorBaseExtra)};${decl(themeVars(creatorDayTheme, false))}}` +
  `:root[data-site="creator"]:not([data-workbench="1"])[data-theme="night"]{color-scheme:dark;${decl(creatorBaseExtra)};${decl(themeVars(creatorNightTheme, true))}}` +
  `:root[data-site="creator"]:not([data-workbench="1"]) .ink{${inkVars(creatorDayTheme, creatorNightTheme)}}` +
  `:root[data-site="creator"]:not([data-workbench="1"])[data-theme="night"] .ink{${inkVars(creatorNightTheme, creatorNightTheme)}}` +
  // Admin
  `:root[data-site="admin"]{${decl(siteAccentVars(adminDay, false))}}` +
  `:root[data-site="admin"][data-theme="night"]{${decl(siteAccentVars(adminNight, true))}}` +
  `:root[data-site="admin"] .ink{${decl(siteAccentVars(adminNight, true))}}` +
  // ACP Workbench Shield (100% original palette, type, radii, shadows)
  `:root[data-workbench="1"]{color-scheme:light;${decl(wbLegacyShared)};${decl(themeVars(workbenchDayTheme, false))}}` +
  `:root[data-workbench="1"][data-theme="night"]{color-scheme:dark;${decl(wbLegacyShared)};${decl(themeVars(workbenchNightTheme, true))}}` +
  `:root[data-workbench="1"] .ink{${inkVars(workbenchDayTheme, workbenchNightTheme)}}` +
  `:root[data-workbench="1"][data-theme="night"] .ink{${inkVars(workbenchNightTheme, workbenchNightTheme)}}` +
  LANG_FONTS_CSS;

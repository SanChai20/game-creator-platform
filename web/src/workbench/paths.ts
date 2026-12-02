// Which pieces of an agent's text name a file in its folder (files.tsx opens them). Plain TypeScript with no imports,
// so tests/acp-files.mjs runs it as it is.

export const IMG = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
/** File names that are clearly files even written without a folder ("README.md", "cover.png"). */
const BARE = /^[\p{L}\p{N}_@.+-]+\.(png|jpe?g|gif|webp|bmp|ico|avif|svg|mp3|wav|ogg|m4a|flac|md|markdown|txt|json|jsonc|js|mjs|cjs|ts|tsx|jsx|css|scss|html?|ya?ml|toml|csv|tsv|xml|glsl|frag|vert|wgsl|shader|py|lua|gd|tscn|cs|cpp|hpp|h|c|rs|go|java|kt|swift|sh|ps1|bat|ini|cfg)$/iu;

/** Libraries named like files ("Three.js"), which are not files of the folder. */
const LIBS = /^(node|three|vue|next|nuxt|express|p5|d3|chart|phaser|pixi|babylon|react|angular|ember|backbone|deno|bun|matter|cannon|howler|tone|anime|socket\.io)\.js$/i;

/**
 * The file a piece of an agent's text names, or null when it is not a path: "docs/art/a.png", "./src/main.js:12",
 * "F:\\game\\docs\\x.md", "docs/art/" (a folder), "README.md". Code ("res.json()"), URLs, commands and words are not.
 */
export function pathIn(text: string): string | null {
  let s = String(text || '').trim();
  if (!s || s.length > 300 || /^[a-z][\w+.-]*:\/\//i.test(s) || /[\n<>|"*?(){}[\]=;,'`$]/.test(s)) return null;
  const abs = /^([A-Za-z]:[\\/]|\/|~[\\/])/.test(s);
  // a space belongs to a full path ("C:\\My Games\\x.png"), never to a relative one, which is more likely a sentence
  if (/\s/.test(s) && !abs) return null;
  if (/^[-@#!+]/.test(s) || s.includes('..')) return null;
  s = s.replace(/(?::\d+){1,2}$|#L\d+(?:-L?\d+)?$/, '');   // a line ("a.js:12:4", "a.js#L12")
  const sep = /[\\/]/.test(s);
  if (sep && /[\\/]$/.test(s)) return /^[\p{L}\p{N}_ .~:\\/-]+$/u.test(s) && /[\p{L}\p{N}]/u.test(s) ? s : null;   // a folder
  const ext = s.match(/\.([A-Za-z][A-Za-z0-9]{0,9})$/);
  if (!ext) return null;
  if (sep) return /^[\p{L}\p{N}_ .~:@+\\/-]+\.[A-Za-z][A-Za-z0-9]*$/u.test(s) ? s : null;
  return BARE.test(s) && !LIBS.test(s) ? s : null;
}

/** The pictures a message names (in `code` or as a link), at most four. */
export function imagesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of String(text || '').matchAll(/(`+)([^`\n]+?)\1|\]\(([^)\s]+)\)/g)) {
    const p = pathIn(m[2] ?? (() => { try { return decodeURI(m[3]); } catch { return m[3]; } })());
    if (p && IMG.test(p) && !out.includes(p)) out.push(p);
    if (out.length >= 4) break;
  }
  return out;
}

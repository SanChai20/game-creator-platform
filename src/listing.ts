// A game's store listing in the platform's languages, as every surface sends it to the web app.
//
// The project row holds the game's own listing (title, tagline, description, controls, cover) in the language it was
// written in (listing_lang, or worked out from the text), and listing_i18n holds it in other platform languages, each
// with an optional cover of its own. Only the languages the live version is played in are sent (projects.langs), and
// the web app picks one for the viewer with pickListing (web/src/languages.ts): theirs, else English, else the game's own.
import { baseListingLang, missingListings, offeredListings, PLATFORM_LANGS, type LanguagesRecord } from '../web/src/languages';
import type { Lang } from '../web/src/i18n/langs';
import { markdownIn, normText } from './standards.js';
import { parseJson } from './util';

export type StoredListing = { title?: string; tagline?: string; description?: string; controls?: string; cover_key?: string; portrait_key?: string };
export type ListingField = 'title' | 'tagline' | 'description' | 'controls';
type Row = { listing_i18n?: string | null; listing_lang?: string | null; langs?: string | null; title?: string | null; tagline?: string | null; description?: string | null; controls?: string | null };

/** The platform languages the live version is played in, as recorded on the project ([] when not known). */
export const projectLangs = (r: { langs?: string | null }): Lang[] => String(r.langs || '').split(',').filter(Boolean) as Lang[];

/** Whether the project has its own designed store cover (never a verification screenshot fallback). */
export function hasDesignedCover(p: { cover_key?: string | null }, v?: { screenshot_key?: string | null } | null): boolean {
  return !!p.cover_key && !p.cover_key.startsWith('shots/') && (!v?.screenshot_key || p.cover_key !== v.screenshot_key);
}

/** Required base listing gaps or plain-text violations on the project record itself. */
export function missingBaseListing(p: Row): string[] {
  const miss: string[] = [];
  if (!String(p.listing_lang || '').trim()) miss.push('listing_language (set listing_language to en, zh, zh-TW, ja, ko, es or another BCP 47 code)');
  const tag = String(p.tagline || '').trim();
  if (!tag) miss.push('tagline (one-line plain-text summary, <= 140 chars)');
  else if (p.title && normText(tag) === normText(p.title)) miss.push('tagline (must not repeat the title)');
  const desc = String(p.description || '').trim();
  if (!desc) miss.push('description (plain-text description, <= 5000 chars, no Markdown/HTML)');
  else {
    const md = markdownIn(desc);
    if (md.length) miss.push(`description (plain text only, remove Markdown/HTML: ${md.join(', ')})`);
  }
  const ctl = String(p.controls || '').trim();
  if (!ctl) miss.push('controls (plain-text how-to-play controls, <= 1000 chars, no Markdown/HTML)');
  else {
    const mc = markdownIn(ctl);
    if (mc.length) miss.push(`controls (plain text only, remove Markdown/HTML: ${mc.join(', ')})`);
  }
  return miss;
}

/** lang (what the game's own listing is in) and i18n (every translated platform listing, with optional localized cover and portrait cover). */
export function listingLangs(r: Row, fields: ListingField[], media: (key: string) => string | null): { lang: string; i18n?: Record<string, Record<string, string | null | undefined>> } {
  const lang = baseListingLang(r), all = parseJson<Record<string, StoredListing>>(r.listing_i18n || '{}', {});
  const offered = offeredListings(lang, Object.keys(all), null).filter((k) => all[k]);
  if (!offered.length) return { lang };
  return { lang, i18n: Object.fromEntries(offered.map((k) => [k, { ...Object.fromEntries(fields.map((f) => [f, all[k][f]])), ...(all[k].cover_key ? { cover: media(all[k].cover_key!) } : {}), ...(all[k].portrait_key ? { portrait: media(all[k].portrait_key!) } : {}) }])) };
}

/** The pictures a language's listing holds besides its text: its cover and its portrait cover (update_project covers, portraits). */
const LISTING_PICTURES = ['cover_key', 'portrait_key'] as const;

/**
 * New listing text merged into the stored translations (game_metadata listing_translations). A language's text is
 * replaced as a whole, and its cover and portrait cover stay: only null (the whole language) or update_project
 * covers/portraits {lang: null} removes a picture.
 */
export function mergeListingText(stored: Record<string, StoredListing>, incoming: Partial<Record<string, StoredListing | null>>): Record<string, StoredListing> {
  const out: Record<string, StoredListing> = { ...stored };
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined) continue;
    if (v === null) { delete out[k]; continue; }
    const pictures = Object.fromEntries(LISTING_PICTURES.filter((f) => out[k]?.[f]).map((f) => [f, out[k][f]])) as StoredListing;
    if (!Object.keys(v).length && !Object.keys(pictures).length) delete out[k];
    else out[k] = { ...v, ...pictures };
  }
  return out;
}

/** Just the names, for places that show a game by name only (friends, invites, chat): {lang, i18n: {zh: {title}}}. */
export const listingTitles = (r: Row) => listingLangs(r, ['title'], () => null);

/** What a release's store listing still lacks across all 6 platform languages (missing fields + plain-text/repeat problems). */
export function listingCoverage(p: Row, _languages?: LanguagesRecord | null): {
  lang: string;
  supported: Lang[];
  missing: { lang: Lang; fields: string[] }[];
  problems: { lang: Lang; field: ListingField; message: string }[];
} {
  const lang = baseListingLang(p);
  const tr = parseJson<Record<string, StoredListing>>(p.listing_i18n || '{}', {});
  const missing = missingListings({ lang, title: p.title || '', tagline: p.tagline || '', description: p.description || '', controls: p.controls || '' }, tr, PLATFORM_LANGS);
  const problems: { lang: Lang; field: ListingField; message: string }[] = [];
  for (const l of PLATFORM_LANGS) {
    if (l === lang) continue;
    const entry = tr[l];
    if (!entry) continue;
    const title = String(entry.title || p.title || '').trim();
    if (entry.tagline && title && normText(entry.tagline) === normText(title)) {
      problems.push({ lang: l, field: 'tagline', message: 'tagline repeats title' });
    }
    if (entry.description) {
      const md = markdownIn(entry.description);
      if (md.length) problems.push({ lang: l, field: 'description', message: `description uses Markdown/HTML (${md.join(', ')})` });
    }
    if (entry.controls) {
      const mc = markdownIn(entry.controls);
      if (mc.length) problems.push({ lang: l, field: 'controls', message: `controls uses Markdown/HTML (${mc.join(', ')})` });
    }
  }
  return { lang, supported: [...PLATFORM_LANGS], missing, problems };
}
export const LANG_NAMES_EN: Record<Lang, string> = { en: 'English', zh: 'Simplified Chinese', 'zh-TW': 'Traditional Chinese', ja: 'Japanese', ko: 'Korean', es: 'Spanish' };

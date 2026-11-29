// What players write where other players read it: reviews, board posts, creator replies (audit D9). The same content
// rules as a level's title (src/content-check.js: never-allowed content, crypto scams, undeclared sexual content) and no
// links, the easiest way to post spam. A game's creator may link from their own board and replies (their site, a
// patch note); an adults-only game's players may describe what the game declares.
import { contentRules } from './content-check.js';

export const LINK = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\.|\b[a-z0-9-]+\.(?:com|net|org|io|gg|xyz|ru|cn|ly|me|app|tk|top|site|link|click|shop)\b/i;
const ADULT = { sexual: 'explicit', violence: 'graphic', blood: true, adult_themes: true };

/** Why this text may not be posted, or null. @param {string} text @param {{ links?: boolean, adult?: boolean }} [o] */
export function writingProblem(text, o = {}) {
  const t = String(text || '');
  if (!t.trim()) return null;
  if (!o.links && LINK.test(t)) return 'Links are not allowed here.';
  const r = contentRules(t, o.adult ? ADULT : null);
  return r && r.reason ? 'That is not allowed here. Keep it about the game and within the community rules.' : null;
}

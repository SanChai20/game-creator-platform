// Preferences that follow the account across devices: the site language, day/night theme, and the games the
// discovery queue has already shown (web/src/account-prefs.ts keeps the browser's copy in step).
import { bad } from './env';
import { isLang } from '../web/src/i18n/langs';

type DB = D1Database;

export const SEEN_MAX = 400;
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** Checks a { lang?, theme? } change: lang is a platform language, theme day | night; null clears either. */
export function cleanPrefs(b: any): { lang?: string | null; theme?: string | null } {
  const out: { lang?: string | null; theme?: string | null } = {};
  if (b && 'lang' in b) { if (b.lang !== null && !isLang(b.lang)) throw bad('Unknown language.'); out.lang = b.lang; }
  if (b && 'theme' in b) { if (b.theme !== null && b.theme !== 'day' && b.theme !== 'night') throw bad('Theme must be day or night.'); out.theme = b.theme; }
  return out;
}

export async function setPrefs(db: DB, userId: string, b: unknown) {
  const p = cleanPrefs(b), keys = Object.keys(p) as ('lang' | 'theme')[];
  if (keys.length) await db.prepare(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).bind(...keys.map((k) => p[k]), userId).run();
  return db.prepare('SELECT lang, theme FROM users WHERE id = ?').bind(userId).first<{ lang: string | null; theme: string | null }>();
}

/** The games the queue has shown this player, newest first. */
export async function seenList(db: DB, userId: string): Promise<string[]> {
  const r = await db.prepare('SELECT slug FROM queue_seen WHERE user_id = ? ORDER BY seen_at DESC LIMIT ?').bind(userId, SEEN_MAX).all<{ slug: string }>();
  return r.results.map((x) => x.slug);
}

/** Records games as seen (the first is the newest) and keeps the newest SEEN_MAX. */
export async function addSeen(db: DB, userId: string, slugs: unknown, at = Date.now()): Promise<string[]> {
  const list = [...new Set((Array.isArray(slugs) ? slugs : []).filter((s): s is string => typeof s === 'string' && SLUG.test(s)))].slice(0, SEEN_MAX);
  if (!list.length) return seenList(db, userId);
  await db.batch([
    // older entries get older times, so the order sent is kept
    ...list.map((s, i) => db.prepare('INSERT INTO queue_seen (user_id, slug, seen_at) VALUES (?, ?, ?) ON CONFLICT(user_id, slug) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)').bind(userId, s, at - i)),
    db.prepare('DELETE FROM queue_seen WHERE user_id = ?1 AND slug NOT IN (SELECT slug FROM queue_seen WHERE user_id = ?1 ORDER BY seen_at DESC LIMIT ?2)').bind(userId, SEEN_MAX),
  ]);
  return seenList(db, userId);
}

export async function clearSeen(db: DB, userId: string) {
  await db.prepare('DELETE FROM queue_seen WHERE user_id = ?').bind(userId).run();
}

// The pure parts of copyright notice handling (src/copyright.ts): what a notice and a counter-notice must contain, how
// the game they name is found, the restore date, and the texts that are forwarded. No platform imports, so the release
// gate and the tests can use them.
import { bad, type Project } from './env';

export const STRIKE_LIMIT = 3;
export const STRIKE_DAYS = 365;
/** Business days between an accepted counter-notice and the restore: §512(g)(2)(C) allows 10 to 14. */
export const RESTORE_BUSINESS_DAYS = 10;
/** Notice statuses that count as a strike against the creator. */
export const STRIKE_STATUSES = ['disabled', 'countered', 'court'] as const;

export type NoticeKind = 'notice' | 'counter';
export interface NoticeInput {
  name?: unknown; organization?: unknown; address?: unknown; phone?: unknown; email?: unknown;
  work?: unknown; material?: unknown; explanation?: unknown; signature?: unknown; notice_id?: unknown;
  good_faith?: unknown; accurate?: unknown; authorized?: unknown; mistake?: unknown; consent?: unknown;
}
export interface CleanNotice {
  kind: NoticeKind; name: string; organization: string; address: string; phone: string; email: string;
  work: string; material: string; explanation: string; signature: string; notice_id: string | null;
  statements: Record<string, true>;
}

export const str = (v: unknown, max: number) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Pure: checks a notice or counter-notice has every element the law requires and returns it cleaned, or throws a 400
 * that names what is missing. The sworn statements must each be ticked, and the signature must be the sender's name.
 */
export function cleanNotice(kind: NoticeKind, b: NoticeInput): CleanNotice {
  const n: CleanNotice = {
    kind, name: str(b.name, 200), organization: str(b.organization, 200), address: str(b.address, 600), phone: str(b.phone, 60),
    email: str(b.email, 200).toLowerCase(), work: str(b.work, 4000), material: str(b.material, 4000), explanation: str(b.explanation, 4000),
    signature: str(b.signature, 200), notice_id: kind === 'counter' ? str(b.notice_id, 40) || null : null, statements: {},
  };
  const missing: string[] = [];
  if (!n.name) missing.push('your full name');
  if (!n.address) missing.push('your postal address');
  if (!n.phone) missing.push('your telephone number');
  if (!EMAIL.test(n.email)) missing.push('a valid email address');
  if (kind === 'notice' && !n.work) missing.push('the copyrighted work');
  if (!n.material) missing.push(kind === 'notice' ? 'the address of the material' : 'the material that was removed and where it was');
  if (kind === 'counter' && !n.notice_id) missing.push('the reference of the notice');
  const need = kind === 'notice' ? ['good_faith', 'accurate', 'authorized'] : ['mistake', 'consent'];
  for (const k of need) { if (b[k as keyof NoticeInput] === true) n.statements[k] = true; else missing.push(`the statement "${k.replace('_', ' ')}"`); }
  if (!n.signature) missing.push('your signature (type your full name)');
  else if (n.name && n.signature.toLowerCase().replace(/\s+/g, ' ') !== n.name.toLowerCase().replace(/\s+/g, ' ')) missing.push('a signature that matches your full name');
  if (missing.length) throw bad(`The ${kind === 'notice' ? 'notice' : 'counter-notice'} is missing ${missing.join(', ')}.`, 'Every item is required by 17 U.S.C. §512.');
  return n;
}

/** Pure: the games named in the text (…/g/<slug>, or a game's own host gcp-<id>-live.…), slugs or ids, in order, unique. */
export function slugsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\/g\/([a-z0-9][a-z0-9-]{0,63})/gi)) out.add(m[1].toLowerCase());
  // a game's own address: gcp-<project id>-live.<game host> (src/hosting.ts, scriptName); ids resolve like slugs
  for (const m of text.matchAll(/\bgcp-([a-z0-9]{6,16})-(?:live|preview)\./gi)) out.add(m[1].toLowerCase());
  return [...out];
}

const observedHoliday = (yr: number, month0: number, day: number): string => {
  const dt = new Date(Date.UTC(yr, month0, day));
  const dow = dt.getUTCDay();
  if (dow === 6) dt.setUTCDate(dt.getUTCDate() - 1);
  else if (dow === 0) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
};
const nthWeekdayHoliday = (yr: number, month0: number, weekday0: number, n: number): string => {
  const first = new Date(Date.UTC(yr, month0, 1)).getUTCDay();
  const offset = (weekday0 - first + 7) % 7;
  return new Date(Date.UTC(yr, month0, 1 + offset + (n - 1) * 7)).toISOString().slice(0, 10);
};
const lastWeekdayHoliday = (yr: number, month0: number, weekday0: number): string => {
  const last = new Date(Date.UTC(yr, month0 + 1, 0));
  const diff = (last.getUTCDay() - weekday0 + 7) % 7;
  last.setUTCDate(last.getUTCDate() - diff);
  return last.toISOString().slice(0, 10);
};
const holidayCache = new Map<number, Set<string>>();
/** Pure: set of YYYY-MM-DD UTC dates for all 11 fixed & observed US federal holidays (5 U.S.C. § 6103) in `yr`. */
export function usFederalHolidays(yr: number): Set<string> {
  let set = holidayCache.get(yr);
  if (set) return set;
  set = new Set([
    observedHoliday(yr, 0, 1),          // New Year's Day (Jan 1)
    nthWeekdayHoliday(yr, 0, 1, 3),     // MLK Day (3rd Mon in Jan)
    nthWeekdayHoliday(yr, 1, 1, 3),     // Presidents' Day (3rd Mon in Feb)
    lastWeekdayHoliday(yr, 4, 1),       // Memorial Day (last Mon in May)
    observedHoliday(yr, 5, 19),         // Juneteenth (Jun 19)
    observedHoliday(yr, 6, 4),          // Independence Day (Jul 4)
    nthWeekdayHoliday(yr, 8, 1, 1),     // Labor Day (1st Mon in Sep)
    nthWeekdayHoliday(yr, 9, 1, 2),     // Columbus Day (2nd Mon in Oct)
    observedHoliday(yr, 10, 11),        // Veterans Day (Nov 11)
    nthWeekdayHoliday(yr, 10, 4, 4),    // Thanksgiving Day (4th Thu in Nov)
    observedHoliday(yr, 11, 25),        // Christmas Day (Dec 25)
  ]);
  holidayCache.set(yr, set);
  return set;
}
export function isUsFederalHoliday(d: Date): boolean {
  const iso = d.toISOString().slice(0, 10);
  const yr = d.getUTCFullYear();
  return usFederalHolidays(yr).has(iso) || usFederalHolidays(yr + 1).has(iso);
}

/** Pure: the moment `days` business days (Monday to Friday excluding US federal holidays, UTC) after t, at the same time of day. */
export function addBusinessDays(t: number, days: number): number {
  const d = new Date(t);
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6 && !isUsFederalHoliday(d)) left--;
  }
  return d.getTime();
}

export interface NoticeRow {
  id: string; kind: NoticeKind; notice_id: string | null; project_id: string | null; owner_id: string | null; user_id: string | null;
  name: string; organization: string; address: string; phone: string; email: string; work: string; material: string; explanation: string;
  signature: string; statements: string; status: string; restore_after: number | null; note: string; net: string;
  created_at: number; decided_at: number | null; decided_by: string | null;
}

/** Pure: the notice as the creator and the counter-notice's sender see it (the sender's phone and address stay private). */
export function noticeText(n: Pick<NoticeRow, 'id' | 'name' | 'organization' | 'email' | 'work' | 'material' | 'explanation' | 'created_at'>): string {
  return [`Reference: ${n.id}`, `Received: ${new Date(n.created_at).toISOString().slice(0, 10)}`, `From: ${n.name}${n.organization ? ` (${n.organization})` : ''}, ${n.email}`,
    `Copyrighted work: ${n.work}`, `Material: ${n.material}`, ...(n.explanation ? [`Also said: ${n.explanation}`] : [])].join('\n');
}
/** Pure: a counter-notice as the sender of the notice gets it (§512(g)(2)(B): a copy, with the subscriber's details). */
export function counterText(c: Pick<NoticeRow, 'id' | 'name' | 'address' | 'phone' | 'email' | 'material' | 'explanation' | 'created_at'>): string {
  return [`Reference: ${c.id}`, `Received: ${new Date(c.created_at).toISOString().slice(0, 10)}`, `From: ${c.name}`, `Address: ${c.address}`, `Telephone: ${c.phone}`, `Email: ${c.email}`,
    `Material removed: ${c.material}`, ...(c.explanation ? [`Also said: ${c.explanation}`] : []),
    'The sender stated under penalty of perjury that they have a good faith belief the material was removed or disabled as a result of mistake or misidentification, and consented to the jurisdiction of the US federal district court for their address (or, outside the US, any judicial district in which the service provider may be found), and to accept service of process from the person who provided the original notice or their agent.'].join('\n');
}

/** The release gate's rule: a game held by a copyright notice cannot go live. */
export function holdReason(p: Pick<Project, 'id'> & { copyright_hold?: string | null }): string | null {
  return p.copyright_hold ? `Access to this game is disabled because of copyright notice ${p.copyright_hold}.` : null;
}


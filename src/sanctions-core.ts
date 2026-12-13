// US sanctions screening, the pure part (src/sanctions.ts does the storage, the daily refresh and the holds).
//
// The lists are OFAC's own files: the SDN list and the consolidated (non-SDN) lists, as the comma-separated exports of
// the Sanctions List Service (a primary file, an alias file and an address file each). Each entry becomes one record per
// name (the primary name and every alias) with the countries the entry is tied to: address countries, nationality,
// citizenship, place of birth and registration, read from the files.
//
// A name on its own is never enough (owner's decision, 2026-12-13): common names are shared by many people. A creator is
// paused for an admin's review only when a name of theirs matches a listed name closely (every word of the shorter name,
// at least two words, small spelling or accent differences only) AND a country of theirs (where they live, where their
// payout account is) is one the entry is tied to. A close name with another country, or with no country on the entry, is
// only recorded for an admin to look at; it does not pause anything. Nothing is ever rejected automatically.

export type EntryType = 'individual' | 'entity';
export interface ListedName { uid: string; list: 'SDN' | 'CONS'; etype: EntryType; name: string; norm: string; countries: string; programs: string; primary: string }
export interface Match { name: ListedName; screened: string; score: number; countryMatch: boolean; level: 'review' | 'logged' }

// ---- names ------------------------------------------------------------------------------------------------------------

/** Words that do not identify anyone: titles, joining particles, company forms. */
const NOISE = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'sir', 'sheikh', 'shaikh', 'haji', 'hajji', 'al', 'el', 'bin', 'ibn', 'bint', 'ben', 'abu', 'abd', 'de', 'del', 'della', 'der', 'den', 'van', 'von', 'da', 'di', 'du', 'dos', 'das', 'la', 'le', 'y', 'and', 'the', 'of',
  'ltd', 'limited', 'llc', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'plc', 'gmbh', 'ag', 'sa', 'sarl', 'srl', 'bv', 'nv', 'oy', 'ab', 'as', 'jsc', 'ojsc', 'pjsc', 'cjsc', 'ooo', 'oao', 'zao', 'pao', 'llp', 'lp', 'fze', 'fzco', 'fzc', 'pte', 'pty', 'sdn', 'bhd', 'kg', 'group', 'holding', 'holdings']);

/** Lower case ASCII words: accents dropped, punctuation and hyphens split words, a few letters spelled out. */
export function normalize(s: string): string {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss').replace(/[æÆ]/g, 'ae').replace(/[øØ]/g, 'o').replace(/[łŁ]/g, 'l').replace(/[đĐ]/g, 'd').replace(/[ıİ]/g, 'i')
    .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/** The words of a name that identify it. */
export function tokens(norm: string): string[] {
  return norm.split(' ').filter((w) => w && !NOISE.has(w));
}

/** Jaro-Winkler similarity of two words, 0 to 1. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array(a.length).fill(false), bm = new Array(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (bm[j] || a[i] !== b[j]) continue;
      am[i] = bm[j] = true; m++; break;
    }
  }
  if (!m) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!am[i]) continue;
    while (!bm[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let p = 0;
  while (p < 4 && p < a.length && p < b.length && a[p] === b[p]) p++;
  return jaro + p * 0.1 * (1 - jaro);
}

/** Every word of a name scores at least this against its partner (spelling and transliteration differences only). */
export const WORD_MIN = 0.92;
/** ... and the words together at least this. */
export const NAME_MIN = 0.95;

/**
 * How closely two names match, 0 when they do not: word order does not matter, a missing middle name does not matter,
 * but every word of the shorter name (at least two) must have its own close partner in the longer one, the shorter name
 * must cover at least half of the longer one, and short words (three letters or fewer) must be equal. A one-word name
 * matches only a one-word name that is exactly the same.
 */
export function nameScore(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s.length === 1) return l.length === 1 && s[0] === l[0] && s[0].length >= 4 ? 1 : 0;
  if (s.length / l.length < 0.5) return 0;
  const used = new Set<number>();
  let sum = 0;
  for (const w of s) {
    let best = 0, at = -1;
    for (let j = 0; j < l.length; j++) {
      if (used.has(j)) continue;
      // short words must be equal; longer ones may differ by a letter or two, not by a whole syllable (Smith, Smithson)
      const v = w.length <= 3 || l[j].length <= 3 ? (w === l[j] ? 1 : 0)
        : Math.abs(w.length - l[j].length) > Math.max(1, Math.floor(Math.min(w.length, l[j].length) / 4)) ? 0 : jaroWinkler(w, l[j]);
      if (v > best) { best = v; at = j; }
    }
    if (best < WORD_MIN) return 0;
    used.add(at); sum += best;
  }
  const score = sum / s.length;
  return score >= NAME_MIN ? score : 0;
}

/** The listed names a creator's names match, each with whether a country matches too (then it is for review). */
export function screen(list: readonly ListedName[], who: { names: string[]; countries: string[]; etype: EntryType }): Match[] {
  const mine = [...new Set(who.names.map((n) => normalize(n)).filter(Boolean))].map((n) => ({ n, t: tokens(n) })).filter((x) => x.t.length);
  const cc = new Set(who.countries.map((c) => String(c || '').toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)));
  const best = new Map<string, Match>();
  for (const e of list) {
    if (e.etype !== who.etype) continue;
    const et = tokens(e.norm);
    for (const m of mine) {
      const score = nameScore(m.t, et);
      if (!score) continue;
      const countryMatch = e.countries.split(',').some((c) => c && cc.has(c));
      const hit: Match = { name: e, screened: m.n, score: Math.round(score * 1000) / 1000, countryMatch, level: countryMatch ? 'review' : 'logged' };
      const key = e.uid + '|' + e.norm, had = best.get(key);
      if (!had || (hit.level === 'review' && had.level !== 'review') || (hit.level === had.level && hit.score > had.score)) best.set(key, hit);
    }
  }
  return [...best.values()].sort((x, y) => (x.level === y.level ? y.score - x.score : x.level === 'review' ? -1 : 1));
}

// ---- countries --------------------------------------------------------------------------------------------------------

/** OFAC's spellings that are not the usual English region names. */
const COUNTRY_ALIASES: Record<string, string> = {
  'korea north': 'KP', 'north korea': 'KP', 'korea democratic peoples republic of': 'KP', 'korea south': 'KR', 'south korea': 'KR', 'korea republic of': 'KR',
  burma: 'MM', myanmar: 'MM', russia: 'RU', 'russian federation': 'RU', iran: 'IR', syria: 'SY', venezuela: 'VE', bolivia: 'BO', laos: 'LA', vietnam: 'VN',
  'congo democratic republic of the': 'CD', 'democratic republic of the congo': 'CD', 'congo republic of the': 'CG', 'republic of the congo': 'CG', congo: 'CG',
  'cote d ivoire': 'CI', 'cote divoire': 'CI', 'ivory coast': 'CI', turkey: 'TR', turkiye: 'TR', 'czech republic': 'CZ', macedonia: 'MK', 'north macedonia': 'MK',
  moldova: 'MD', tanzania: 'TZ', 'united kingdom': 'GB', uk: 'GB', 'great britain': 'GB', 'united states': 'US', usa: 'US', 'united states of america': 'US',
  'west bank': 'PS', gaza: 'PS', 'palestinian territories': 'PS', palestine: 'PS', crimea: 'UA', 'region crimea': 'UA', 'region kherson': 'UA', 'region zaporizhzhia': 'UA', 'region donetsk peoples republic': 'UA', 'region luhansk peoples republic': 'UA',
  'bosnia and herzegovina': 'BA', 'bosnia herzegovina': 'BA', 'netherlands antilles': 'CW', 'cabo verde': 'CV', 'cape verde': 'CV', 'brunei': 'BN', 'swaziland': 'SZ', 'eswatini': 'SZ',
  'hong kong': 'HK', macau: 'MO', macao: 'MO', taiwan: 'TW', 'the gambia': 'GM', gambia: 'GM', 'the bahamas': 'BS', bahamas: 'BS', 'saint kitts and nevis': 'KN', 'st kitts and nevis': 'KN',
  'saint vincent and the grenadines': 'VC', 'saint lucia': 'LC', 'sao tome and principe': 'ST', 'timor leste': 'TL', 'east timor': 'TL', 'micronesia federated states of': 'FM', 'kosovo': 'XK',
  'the netherlands': 'NL', 'holland': 'NL', 'uae': 'AE', 'united arab emirates': 'AE', 'vatican city': 'VA', 'holy see': 'VA', 'curacao': 'CW', 'sint maarten': 'SX', 'british virgin islands': 'VG', 'virgin islands british': 'VG',
};
let COUNTRIES: Map<string, string> | null = null;
function countryIndex(): Map<string, string> {
  if (COUNTRIES) return COUNTRIES;
  const m = new Map<string, string>();
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b), name = dn.of(code);
      if (!name || name === code || /unknown/i.test(name)) continue;
      m.set(normalize(name), code);
      // "Myanmar (Burma)", "Congo - Kinshasa": the part before the bracket or dash as well
      const head = normalize(name.split(/[(\-–]/)[0]);
      if (head && !m.has(head)) m.set(head, code);
    }
  } catch { /* no Intl region names: the aliases alone */ }
  for (const [k, v] of Object.entries(COUNTRY_ALIASES)) m.set(normalize(k), v);
  return (COUNTRIES = m);
}

/** The ISO 3166 code of a country named in OFAC's files, or null. */
export function countryCode(name: string): string | null {
  const n = normalize(name).replace(/^region /, '');
  if (!n) return null;
  const idx = countryIndex();
  return idx.get(n) ?? idx.get('region ' + n) ?? null;
}

/** Countries an entry's remarks tie it to: nationality, citizenship, place of birth, registration. */
export function remarkCountries(remarks: string): string[] {
  const out = new Set<string>(), r = String(remarks || '');
  for (const m of r.matchAll(/(?:nationality(?: of registration)?|citizen|citizenship|country of registration|registration country|organization established date[^;]*?;\s*registered in)\s*:?\s*([^;.()]+)/gi)) {
    const c = countryCode(m[1]); if (c) out.add(c);
  }
  // POB Damascus, Syria; POB Tehran, Iran: the country is the last part of the place
  for (const m of r.matchAll(/\bPOB\s+([^;]+)/g)) {
    const parts = m[1].split(','), c = countryCode(parts[parts.length - 1]);
    if (c) out.add(c);
  }
  return [...out];
}

// ---- OFAC's files ------------------------------------------------------------------------------------------------------

/** OFAC's comma-separated files: quoted fields with commas inside, "-0-" for an empty value, no header. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], f = '', q = false;
  const s = String(text || '').replace(/\u001a/g, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += ch;
      continue;
    }
    if (ch === '"') q = true;
    else if (ch === ',') { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else f += ch;
  }
  row.push(f);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows.map((r) => r.map((x) => { const v = x.trim(); return v === '-0-' ? '' : v; }));
}

export interface ListFiles { prim: string; alt: string; add: string }

/** One list (SDN or consolidated) as listed names: individuals and entities; vessels and aircraft are left out. */
export function parseList(list: 'SDN' | 'CONS', f: ListFiles): { entries: number; names: ListedName[] } {
  const countries = new Map<string, Set<string>>();
  const add = (id: string, c: string | null) => { if (!c) return; let s = countries.get(id); if (!s) countries.set(id, (s = new Set())); s.add(c); };
  for (const r of parseCsv(f.add)) if (r[0]) add(r[0], countryCode(r[4] || ''));
  const prim = new Map<string, { name: string; etype: EntryType; programs: string }>();
  for (const r of parseCsv(f.prim)) {
    const id = r[0], name = r[1] || '', type = (r[2] || '').toLowerCase();
    if (!id || !/^\d+$/.test(id) || !name || type === 'vessel' || type === 'aircraft') continue;
    prim.set(id, { name, etype: type === 'individual' ? 'individual' : 'entity', programs: (r[3] || '').replace(/\]\s*\[/g, ', ').replace(/[[\]]/g, '').slice(0, 200) });
    for (const c of remarkCountries(r[11] || '')) add(id, c);
  }
  const names: ListedName[] = [];
  const push = (id: string, name: string) => {
    const p = prim.get(id); if (!p || !name) return;
    const norm = normalize(name); if (!tokens(norm).length) return;
    names.push({ uid: `${list}:${id}`, list, etype: p.etype, name: name.slice(0, 300), norm: norm.slice(0, 300), countries: [...(countries.get(id) || [])].sort().join(','), programs: p.programs, primary: p.name.slice(0, 300) });
  };
  for (const [id, p] of prim) push(id, p.name);
  for (const r of parseCsv(f.alt)) if (r[0]) push(r[0], r[3] || '');
  return { entries: prim.size, names };
}

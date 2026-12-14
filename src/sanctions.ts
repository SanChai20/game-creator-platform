// US sanctions screening (owner's decision, 2026-12-13). The matching rules are in src/sanctions-core.ts.
//
// The lists: OFAC's SDN list and its consolidated (non-SDN) lists, and the Commerce Department's Entity List and Denied
// Persons List (added 2026-12-13, same matching rule), downloaded once a day by the scheduled job (and every 10 minutes
// until a first copy is stored), from trade.gov's Consolidated Screening List file or, failing that, OFAC's lists from
// OFAC's own Sanctions List Service (which does not carry the Commerce lists). A copy whose files have not
// changed is not stored again; a changed copy is stored in full, becomes current, and every creator with payout details
// is screened again.
//
// When: a creator is screened when they link a payout account, before each withdrawal is requested, created and funded,
// and whenever the list changes. A close name with a matching country pauses that creator's withdrawals (hold reason
// sanctions_review) and tells the admins; an admin clears it (not the same person) or confirms it. A close name without
// a matching country is recorded only. Nothing else about the creator changes, and nothing is rejected automatically.
//
// With no list stored, a live deployment holds withdrawals (sanctions_list_unavailable) rather than pay unscreened; a
// sandbox goes on. A list that could not be refreshed for days is still used, and the admins are told once a day.
import { AppError, type Env } from './env';
import { moneyAlertMail } from './mail';
import { now, rid, sha256 } from './util';
import { wiseMode } from './wise';
import { acquire, release } from './locks';
import { CslReader, CsvReader, cslNames, indexList, parseList, screen, unscreenable, type ListIndex, type ListedName, type Match } from './sanctions-core';

/** trade.gov's Consolidated Screening List file: OFAC's SDN and non-SDN lists merged with other agencies' lists, free and
 *  without a key, updated as the agencies publish. The Treasury's entries and the Commerce Entity List and Denied Persons List are used. First choice, because OFAC's own
 *  service does not complete a TLS handshake with Cloudflare Workers (HTTP 525, seen 2026-12-13). */
export const CSL_URL = 'https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.csv';
/** OFAC's own files, as the fallback: the Sanctions List Service, then the Treasury's older paths (which redirect to it). */
export const OFAC_SOURCES = [
  { name: 'sls', base: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/', sdn: ['SDN.CSV', 'ALT.CSV', 'ADD.CSV'], cons: ['CONS_PRIM.CSV', 'CONS_ALT.CSV', 'CONS_ADD.CSV'] },
  { name: 'treasury', base: 'https://www.treasury.gov/ofac/downloads/', sdn: ['sdn.csv', 'alt.csv', 'add.csv'], cons: ['consolidated/cons_prim.csv', 'consolidated/cons_alt.csv', 'consolidated/cons_add.csv'] },
] as const;
/** A download with fewer entries than this is taken for a broken one (an error page, a cut-off file) and not stored. */
const MIN_SDN = 3000, MIN_CONS = 50;
/** The Commerce lists in the CSL file (Entity List about 3,000 entries, Denied Persons List about 800 at the end of 2026):
 *  a CSL download with far fewer is incomplete. OFAC's own files (the fallback) do not carry them. */
const MIN_EL = 500, MIN_DPL = 100;
/** Creators screened again per scheduled run after a list change; the 10-minute run carries on with the rest. */
const RESCREEN_PER_RUN = 300;
/** Days without a successful refresh before the admins are told (once a day). */
export const STALE_DAYS = 3;
/** A list not refreshed for this long is too old to screen a withdrawal against: live funding waits (list 3). */
export const MAX_LIST_AGE_DAYS = 7;
const SCRIPT_NOTE = 'Name not in Latin letters: compare it by hand';
const DAY = 86400000;

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string>; body?: ReadableStream<Uint8Array> | null }>;
export type SanctionsStatus = 'unscreened' | 'clear' | 'review' | 'blocked';

async function download(fetcher: Fetcher, base: string, file: string): Promise<string> {
  const r = await fetcher(base + file);
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
  return r.text();
}

type Fetched = { source: string; hash: string; sdn: number; cons: number; el?: number; dpl?: number; names: ListedName[] };

/** The CSL file, read as it arrives (it is large; only the Treasury's rows are kept). */
async function fetchCsl(fetcher: Fetcher): Promise<Fetched> {
  const r = await fetcher(CSL_URL);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const csv = new CsvReader(), csl = new CslReader();
  if (r.body) {
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; csl.rows(csv.push(value)); }
  } else csl.rows(csv.push(await r.text()));
  csl.rows(csv.finish());
  const { sdn, cons, el, dpl, names } = cslNames(csl.entries);
  if (el < MIN_EL || dpl < MIN_DPL) throw new Error(`the download looks incomplete (${el} Entity List and ${dpl} Denied Persons List entries)`);
  return { source: 'csl', hash: await sha256(JSON.stringify(csl.entries)), sdn, cons, el, dpl, names };
}

/** OFAC's six files from the first of its addresses that answers in full. */
async function fetchOfac(fetcher: Fetcher): Promise<Fetched> {
  const errors: string[] = [];
  for (const src of OFAC_SOURCES) {
    try {
      const f = await Promise.all(src.sdn.map((x) => download(fetcher, src.base, x)));
      const c = await Promise.all(src.cons.map((x) => download(fetcher, src.base, x)));
      const sdn = parseList('SDN', { prim: f[0], alt: f[1], add: f[2] }), cons = parseList('CONS', { prim: c[0], alt: c[1], add: c[2] });
      return { source: 'ofac-' + src.name, hash: await sha256(f.join('\n\u0000\n') + '\n\u0001\n' + c.join('\n\u0000\n')), sdn: sdn.entries, cons: cons.entries, names: [...sdn.names, ...cons.names] };
    } catch (e) { errors.push(`${src.name}: ${(e as Error).message}`); }
  }
  throw new Error(errors.join('; '));
}

/** The lists from the first source that answers in full and looks complete. */
async function fetchLists(fetcher: Fetcher): Promise<Fetched> {
  const errors: string[] = [];
  for (const [name, get] of [['csl', fetchCsl], ['ofac', fetchOfac]] as const) {
    try {
      const f = await get(fetcher);
      if (f.sdn < MIN_SDN || f.cons < MIN_CONS) throw new Error(`the download looks incomplete (${f.sdn} SDN and ${f.cons} non-SDN entries)`);
      return f;
    } catch (e) { errors.push(`${name}: ${(e as Error).message}`); }
  }
  throw new Error(errors.join('; ').slice(0, 300) + '; the stored list is kept');
}

let cache: { version: string; index: ListIndex } | null = null;

/** The current list, kept in memory per version. null when none has been stored yet, or when what was read is not the
 *  whole of one version (review v1 P1-18: a refresh that switched versions and deleted the old one during the read gave
 *  a partial, even empty, list, and a creator screened against it came out clear). It is read again once; a list that
 *  still does not add up counts as no list (a live withdrawal then waits). */
export async function currentList(env: Env): Promise<{ version: string; index: ListIndex } | null> {
  for (let n = 0; n < 2; n++) {
    const v = await env.DB.prepare('SELECT version, names FROM sanctions_lists WHERE current = 1').first<{ version: string; names: number }>();
    if (!v) return null;
    if (cache?.version === v.version) return cache;
    const rows = (await env.DB.prepare('SELECT uid, list, etype, name, norm, countries, programs, primary_name FROM sanctions_names WHERE version = ?').bind(v.version)
      .all<Omit<ListedName, 'primary'> & { primary_name: string }>()).results;
    if (!rows.length || rows.length !== v.names) { console.error('sanctions list read incomplete', v.version, rows.length, v.names); continue; }
    cache = { version: v.version, index: indexList(rows.map(({ primary_name, ...r }) => ({ ...r, primary: primary_name }))) };
    return cache;
  }
  return null;
}

async function setState(env: Env, patch: { last_attempt_at?: number; last_ok_at?: number; last_error?: string | null; stale_alerted_at?: number; refresh_requested_at?: number }) {
  await env.DB.prepare('INSERT OR IGNORE INTO sanctions_state (id) VALUES (1)').run();
  const keys = Object.keys(patch);
  if (keys.length) await env.DB.prepare(`UPDATE sanctions_state SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).bind(...keys.map((k) => (patch as Record<string, unknown>)[k] ?? null)).run();
}

export async function sanctionsState(env: Env) {
  const [s, l, counts] = await Promise.all([
    env.DB.prepare('SELECT last_attempt_at, last_ok_at, last_error, refresh_requested_at FROM sanctions_state WHERE id = 1').first<{ last_attempt_at: number | null; last_ok_at: number | null; last_error: string | null; refresh_requested_at: number | null }>(),
    env.DB.prepare('SELECT version, entries, names, source, fetched_at FROM sanctions_lists WHERE current = 1').first(),
    env.DB.prepare("SELECT SUM(status = 'open') AS open, SUM(status = 'logged') AS logged, SUM(status = 'confirmed') AS confirmed FROM sanctions_hits").first<{ open: number | null; logged: number | null; confirmed: number | null }>(),
  ]);
  return { list: l || null, last_attempt_at: s?.last_attempt_at ?? null, last_ok_at: s?.last_ok_at ?? null, last_error: s?.last_error ?? null, refresh_pending: !!s?.refresh_requested_at && s.refresh_requested_at >= (s.last_attempt_at || 0), open: counts?.open || 0, logged: counts?.logged || 0, confirmed: counts?.confirmed || 0 };
}

/** Stores a parsed list as a new version and makes it current. The old version's rows go afterwards, a slice at a time. */
async function store(env: Env, version: string, hash: string, source: string, entries: number, names: ListedName[]): Promise<void> {
  // a version left half-written by a run that stopped is written again from the start
  await deleteVersion(env, version);
  // statements are made one batch at a time, so the whole list is never held twice in memory
  const COLS = 9, PER = Math.floor(100 / COLS), STMTS = 50;
  for (let i = 0; i < names.length; i += PER * STMTS) {
    const stmts = [];
    for (let j = i; j < Math.min(names.length, i + PER * STMTS); j += PER) {
      const part = names.slice(j, Math.min(j + PER, names.length));
      stmts.push(env.DB.prepare(`INSERT INTO sanctions_names (version, uid, list, etype, name, norm, countries, programs, primary_name) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`)
        .bind(...part.flatMap((n) => [version, n.uid, n.list, n.etype, n.name, n.norm, n.countries, n.programs, n.primary])));
    }
    await env.DB.batch(stmts);
  }
  const t = now();
  await env.DB.batch([
    env.DB.prepare('UPDATE sanctions_lists SET current = 0 WHERE current = 1'),
    env.DB.prepare('INSERT OR REPLACE INTO sanctions_lists (version, hash, entries, names, source, fetched_at, current) VALUES (?, ?, ?, ?, ?, ?, 1)').bind(version, hash, entries, names.length, source, t),
  ]);
  // the names just stored are the current list: kept in memory as they are, not read back
  cache = { version, index: indexList(names) };
  const old = (await env.DB.prepare('SELECT version FROM sanctions_lists WHERE current = 0').all<{ version: string }>()).results;
  for (const o of old) { await deleteVersion(env, o.version); await env.DB.prepare('DELETE FROM sanctions_lists WHERE version = ? AND current = 0').bind(o.version).run(); }
}

async function deleteVersion(env: Env, version: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const r = await env.DB.prepare('DELETE FROM sanctions_names WHERE rowid IN (SELECT rowid FROM sanctions_names WHERE version = ? LIMIT 5000)').bind(version).run();
    if (!r.meta.changes) return;
  }
}

/**
 * The daily refresh: downloads OFAC's files, and when they changed stores them and screens every creator with payout
 * details again. Returns what happened. One run at a time.
 */
export async function refreshSanctions(env: Env, o: { fetcher?: Fetcher } = {}): Promise<{ result: 'changed' | 'unchanged' | 'failed' | 'busy'; version?: string; names?: number; rescreened?: number; error?: string }> {
  const lease = await acquire(env, 'sanctions refresh', 15 * 60000);
  if (!lease) return { result: 'busy' };
  const t = now();
  try {
    await setState(env, { last_attempt_at: t });
    let files: Fetched | undefined;
    try { files = await fetchLists(o.fetcher || ((u) => fetch(u, { headers: { accept: 'text/csv,text/plain,*/*' } }))); }
    catch (e) { return await failed(env, (e as Error).message); }
    const hash = files!.hash, version = hash.slice(0, 16);
    const cur = await env.DB.prepare('SELECT version, hash FROM sanctions_lists WHERE current = 1').first<{ version: string; hash: string }>();
    if (cur?.hash === hash) {
      await setState(env, { last_ok_at: t, last_error: null });
      // creators not screened against this version yet (a run stopped while screening) are screened now
      return { result: 'unchanged', version, rescreened: await rescreen(env, version, RESCREEN_PER_RUN) };
    }
    const names = files.names, source = files.source, entries = files.sdn + files.cons + (files.el || 0) + (files.dpl || 0);
    files = undefined;
    await store(env, version, hash, source, entries, names);
    await setState(env, { last_ok_at: t, last_error: null });
    return { result: 'changed', version, names: names.length, rescreened: await rescreen(env, version, RESCREEN_PER_RUN) };
  } finally { await release(env, lease).catch(() => {}); }
}

async function failed(env: Env, error: string) {
  console.error('sanctions list refresh failed', error);
  await setState(env, { last_error: error.slice(0, 300) });
  const s = await env.DB.prepare('SELECT last_ok_at, stale_alerted_at FROM sanctions_state WHERE id = 1').first<{ last_ok_at: number | null; stale_alerted_at: number | null }>();
  const t = now();
  if ((!s?.last_ok_at || s.last_ok_at < t - STALE_DAYS * DAY) && (!s?.stale_alerted_at || s.stale_alerted_at < t - DAY)) {
    await setState(env, { stale_alerted_at: t });
    await moneyAlertMail(env, 'the sanctions list could not be refreshed', [
      s?.last_ok_at ? `The sanctions list was last refreshed ${new Date(s.last_ok_at).toISOString().slice(0, 10)}; refreshing has failed since. The stored copy is still used for screening.` : 'No OFAC sanctions list has been stored yet, so live withdrawals wait until one is.',
      `Last error: ${error.slice(0, 200)}`, 'Check Admin, Money, Sanctions, and press Refresh now once the source answers again.']).catch(() => 0);
  }
  return { result: 'failed' as const, error };
}

/** Every 10 minutes: a refresh an admin asked for, and until a first list is stored, one try an hour. (The refresh
 *  reads a large file and writes tens of thousands of rows: it runs in a scheduled run, not in an admin's request.) */
export async function bootstrapSanctions(env: Env, o: { fetcher?: Fetcher } = {}): Promise<string> {
  const s = await env.DB.prepare('SELECT last_attempt_at, refresh_requested_at FROM sanctions_state WHERE id = 1').first<{ last_attempt_at: number | null; refresh_requested_at: number | null }>();
  const asked = !!s?.refresh_requested_at && s.refresh_requested_at >= (s.last_attempt_at || 0);
  const cur = await env.DB.prepare('SELECT version FROM sanctions_lists WHERE current = 1').first<{ version: string }>();
  // creators not yet screened against the current list (a refresh screens a slice; the rest follow here)
  if (!asked && cur) return `stored, ${await rescreen(env, cur.version, RESCREEN_PER_RUN)} screened`;
  if (!asked && s?.last_attempt_at && s.last_attempt_at > now() - 3600000) return 'waiting';
  return (await refreshSanctions(env, o)).result;
}

/** Admin, Refresh now: the next 10-minute run refreshes the list. */
export async function requestSanctionsRefresh(env: Env): Promise<void> {
  await setState(env, { refresh_requested_at: now() });
}

/** Creators with payout details not yet screened against this version. */
async function rescreen(env: Env, version: string, max: number): Promise<number> {
  const rows = (await env.DB.prepare('SELECT user_id FROM payout_profiles WHERE sanctions_version IS NOT ? ORDER BY updated_at LIMIT ?').bind(version, max).all<{ user_id: string }>()).results;
  let n = 0;
  for (const r of rows) {
    try { await screenCreator(env, r.user_id, 'list'); n++; }
    catch (e) { console.error('sanctions rescreen failed', r.user_id, (e as Error).message); }
  }
  return n;
}

type ScreenProfile = { user_id: string; legal_name: string; entity: string; country: string | null; recipient_country: string | null; recipient_holder: string | null; verification_resolved_name: string | null; sanctions_status: SanctionsStatus };

/** The status that follows from a creator's recorded matches. */
async function statusFrom(env: Env, userId: string): Promise<SanctionsStatus> {
  const r = await env.DB.prepare("SELECT SUM(status = 'confirmed') AS c, SUM(status = 'open') AS o FROM sanctions_hits WHERE user_id = ?").bind(userId).first<{ c: number | null; o: number | null }>();
  return r?.c ? 'blocked' : r?.o ? 'review' : 'clear';
}

/**
 * Screens one creator's names (legal name, payout account holder, the name the payout provider resolved) against the
 * current list, records what it finds and saves the creator's status. Returns the status, and whether a list was used.
 */
export async function screenCreator(env: Env, userId: string, trigger: 'bind' | 'payout' | 'list' | 'admin' | 'settlement'): Promise<{ status: SanctionsStatus; screened: boolean; matches: Match[] }> {
  const p = await env.DB.prepare('SELECT user_id, legal_name, entity, country, recipient_country, recipient_holder, verification_resolved_name, sanctions_status FROM payout_profiles WHERE user_id = ?').bind(userId).first<ScreenProfile>();
  if (!p) return { status: 'unscreened', screened: false, matches: [] };
  const list = await currentList(env);
  if (!list) return { status: p.sanctions_status || 'unscreened', screened: false, matches: [] };
  const countries = [p.country, p.recipient_country].filter((c): c is string => !!c).map((c) => c.toUpperCase());
  const matches = screen(list.index, { names: [p.legal_name, p.recipient_holder || '', p.verification_resolved_name || ''], countries, etype: p.entity === 'company' ? 'entity' : 'individual' });
  const t = now();
  let raised = 0;
  for (const m of matches) {
    const sig = (await sha256([m.name.uid, m.name.norm, m.name.countries, m.screened].join('|'))).slice(0, 32);
    const ins = await env.DB.prepare(`INSERT OR IGNORE INTO sanctions_hits (id, user_id, sig, uid, list, listed_name, primary_name, programs, entry_countries, screened_name, creator_countries, score, level, status, trigger, version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind('sx_' + rid(16), userId, sig, m.name.uid, m.name.list, m.name.name, m.name.primary, m.name.programs, m.name.countries, m.screened, countries.join(','), m.score, m.level, m.level === 'review' ? 'open' : 'logged', trigger, list.version, t).run();
    if (ins.meta.changes) { if (m.level === 'review') raised++; continue; }
    // the same listed name seen before as a name-only match: the creator's countries now match it, so it is raised
    if (m.level === 'review') {
      const up = await env.DB.prepare("UPDATE sanctions_hits SET level = 'review', status = 'open', creator_countries = ?, trigger = ?, version = ?, created_at = ? WHERE user_id = ? AND sig = ? AND status = 'logged'")
        .bind(countries.join(','), trigger, list.version, t, userId, sig).run();
      if (up.meta.changes) raised++;
    }
  }
  // a name in another script than Latin cannot be compared with the lists: an admin compares it by hand (once per name;
  // a cleared one stays cleared)
  const byHand = unscreenable([p.legal_name, p.recipient_holder || '', p.verification_resolved_name || '']);
  for (const n of byHand) {
    const sig = (await sha256(['script', n].join('|'))).slice(0, 32);
    const ins = await env.DB.prepare(`INSERT OR IGNORE INTO sanctions_hits (id, user_id, sig, uid, list, listed_name, primary_name, programs, entry_countries, screened_name, creator_countries, score, level, status, trigger, version, created_at)
        VALUES (?, ?, ?, 'script', 'SCRIPT', ?, ?, '', '', ?, ?, 0, 'review', 'open', ?, ?, ?)`)
      .bind('sx_' + rid(16), userId, sig, SCRIPT_NOTE, SCRIPT_NOTE, n, countries.join(','), trigger, list.version, t).run();
    if (ins.meta.changes) await moneyAlertMail(env, 'a creator\'s name needs a sanctions check by hand', [
      `Creator ${userId}: the name "${n}" is not in Latin letters, so it cannot be compared with the sanctions lists automatically.`,
      'Their withdrawals wait until an admin compares it by hand (with its Latin spelling) in Admin, Money, Sanctions.']).catch(() => 0);
  }
  const status = await statusFrom(env, userId);
  await env.DB.prepare('UPDATE payout_profiles SET sanctions_status = ?, sanctions_version = ?, sanctions_at = ? WHERE user_id = ?').bind(status, list.version, t, userId).run();
  if (raised) {
    const top = matches.find((m) => m.level === 'review')!;
    await moneyAlertMail(env, 'a creator needs a sanctions review', [
      `Creator ${userId}: "${top.screened}" closely matches "${top.name.name}" (${top.name.list} ${top.name.uid}, ${top.name.programs || 'no program'}), and a country matches (${top.name.countries}).`,
      'Their withdrawals wait until an admin reviews it in Admin, Money, Sanctions. A close name alone is not a match: check the date of birth, address and other details on the OFAC entry before confirming.']).catch(() => 0);
  }
  return { status, screened: true, matches };
}

/**
 * Why a withdrawal must wait for sanctions screening, or null: the creator is screened again now (before the request, the
 * transfer and the funding), a match under review or confirmed holds it, and on a live deployment so does having no
 * list at all.
 */
export async function sanctionsHold(env: Env, userId: string, trigger: 'payout' | 'settlement' = 'payout'): Promise<'sanctions_review' | 'sanctions_list_unavailable' | null> {
  const r = await screenCreator(env, userId, trigger);
  if (r.status === 'review' || r.status === 'blocked') return 'sanctions_review';
  if (wiseMode(env) === 'live' && (!r.screened || await listTooOld(env))) return 'sanctions_list_unavailable';
  return null;
}

/** The stored list was last refreshed more than MAX_LIST_AGE_DAYS ago (refreshing kept failing). */
export async function listTooOld(env: Env, at = now()): Promise<boolean> {
  const s = await env.DB.prepare('SELECT last_ok_at FROM sanctions_state WHERE id = 1').first<{ last_ok_at: number | null }>();
  return !s?.last_ok_at || s.last_ok_at < at - MAX_LIST_AGE_DAYS * DAY;
}

/** The same answer as sanctionsHold from what is on record, without screening again or writing anything: for pages
 *  that only show a creator's state (the final settlement view). */
export async function sanctionsHoldOnRecord(env: Env, userId: string): Promise<'sanctions_review' | 'sanctions_list_unavailable' | null> {
  const p = await env.DB.prepare('SELECT sanctions_status FROM payout_profiles WHERE user_id = ?').bind(userId).first<{ sanctions_status: SanctionsStatus }>();
  if (p?.sanctions_status === 'review' || p?.sanctions_status === 'blocked') return 'sanctions_review';
  if (wiseMode(env) === 'live' && (!(await env.DB.prepare('SELECT 1 FROM sanctions_lists WHERE current = 1').first()) || await listTooOld(env))) return 'sanctions_list_unavailable';
  return null;
}

/** Admin, Money, Sanctions: matches to review first, then recent name-only records. */
export async function sanctionsHits(env: Env, which: 'open' | 'all' = 'open') {
  const where = which === 'open' ? "WHERE h.status = 'open'" : '';
  return (await env.DB.prepare(`SELECT h.*, u.email, u.name AS user_name FROM sanctions_hits h LEFT JOIN users u ON u.id = h.user_id ${where} ORDER BY h.status = 'open' DESC, h.created_at DESC LIMIT 200`).all()).results;
}

/** An admin's decision on a match: cleared (a different person: withdrawals go on) or confirmed (they stay held). */
export async function reviewSanctionsHit(env: Env, adminId: string, hitId: string, decision: 'clear' | 'confirm', note: string): Promise<SanctionsStatus> {
  if (!String(note || '').trim()) throw new AppError(400, 'Say what you checked.', 'note_required');
  const h = await env.DB.prepare("SELECT user_id FROM sanctions_hits WHERE id = ? AND status IN ('open', 'logged', 'confirmed', 'cleared')").bind(hitId).first<{ user_id: string }>();
  if (!h) throw new AppError(404, 'No such match.', 'not_found');
  await env.DB.prepare('UPDATE sanctions_hits SET status = ?, reviewed_by = ?, reviewed_at = ?, note = ? WHERE id = ?').bind(decision === 'clear' ? 'cleared' : 'confirmed', adminId, now(), String(note).slice(0, 500), hitId).run();
  const status = await statusFrom(env, h.user_id);
  await env.DB.prepare('UPDATE payout_profiles SET sanctions_status = ? WHERE user_id = ?').bind(status, h.user_id).run();
  return status;
}

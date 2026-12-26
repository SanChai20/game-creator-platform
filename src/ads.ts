// Ad conversion measurement (docs/ad-measurement.md): tells an ad network which of its clicks led to a sign-up, a first
// play, a first published game or a purchase. Reddit only for now.
//
// Server to server: the site loads no ad script and no ad pixel, so nothing here can slow a page or be read by a game.
// Nothing is kept or sent about anyone who did not arrive from an ad and agree to it (the question is AdPrompt in
// web/src/ad-choice.tsx). Sign-up, play and payment code never call this file's sender: a scheduled job reads the
// business tables, records each conversion once in ad_events and sends it, so an ad network that is down or slow can
// never delay or fail a sign-up or a payment.
import type { Env } from './env';
import { isHttps, readCookie } from './auth';
import { getSettings, type Settings } from './settings';
import { resolveSiteOrigins } from './sites';
import { b64u, now, sha256, unb64 } from './util';
import type {} from './sandbox/stage';

/**
 * Whether the published Cookie Policy and Privacy Policy describe ad measurement (they do since 2026-12-22). While this is
 * false the feature stays off even with every key set. Change it only together with the legal text (tests/ads.mjs checks).
 */
export const AD_POLICY = { published: true };

const DAY = 86400_000;
/** How long an ad click counts: Reddit's longest click window is 28 days, so nothing is kept longer than it is useful. */
export const CLICK_DAYS = 28;
/** Reddit refuses events older than seven days; an event this old is not worth trying any more. */
const SEND_WITHIN_MS = 6.5 * DAY;
/** The report's rows (counts per campaign) are kept this long. */
const EVENT_KEEP_DAYS = 180;
const MAX_ATTEMPTS = 8;
/** Reddit takes at most 1,000 events a request; a run sends at most one full batch. */
const BATCH = 500;
const SENDING_LEASE_MS = 15 * 60_000;

export type AdKind = 'sign_up' | 'first_play' | 'first_publish' | 'purchase';

// ---- configuration ----------------------------------------------------------------------------------------------------
/** The pixel id and token, or null when either is missing (then nothing can be sent, not even a test). */
export function redditKeys(env: Env, s: Settings): { pixel: string; token: string } | null {
  const pixel = String(s.reddit_pixel_id || '').trim(), token = String(env.REDDIT_CONVERSIONS_TOKEN || '').trim();
  return /^[A-Za-z0-9_-]{3,64}$/.test(pixel) && token ? { pixel, token } : null;
}
/** Ad measurement is on: the keys are set and the legal pages say so. */
export const adsOn = (env: Env, s: Settings) => AD_POLICY.published && !!redditKeys(env, s);
/** The age a person must say they have reached before anything is measured. Never under 13, which Reddit's terms bar. */
export const adsMinAge = (s: Settings) => Math.max(13, Math.min(99, Math.round(Number(s.ads_min_age)) || 18));

// ---- the browser's choice and its ad click (one first-party, HttpOnly cookie) --------------------------------------------
const AD_COOKIE = 'gcp_ads';
export interface AdClick {
  click: string;                                // rdt_cid
  source?: string; medium?: string; campaign?: string; content?: string;   // utm_*
  landed: number; consent: number; age: number;
}
/** What this browser answered: 'no', or 'yes' with the click it agreed to share (null once an account has taken it). */
export type AdChoice = { choice: 'no' } | { choice: 'yes'; ad: AdClick | null };

const cleanClick = (v: unknown) => { const c = String(v ?? '').trim(); return /^[\w.~+/=-]{4,512}$/.test(c) ? c : null; };
const cleanUtm = (v: unknown) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) || undefined;

/** An ad click as the page or a stored copy gives it, checked; null when it is no usable click or is too old. */
export function parseAdClick(raw: unknown, t = now()): AdClick | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const click = cleanClick(r.click), landed = Number(r.landed), consent = Number(r.consent), age = Number(r.age);
  if (!click || !(landed > t - CLICK_DAYS * DAY) || landed > t + 60_000 || !(consent > 0) || !(age >= 13)) return null;
  return { click, source: cleanUtm(r.source), medium: cleanUtm(r.medium), campaign: cleanUtm(r.campaign), content: cleanUtm(r.content), landed, consent, age };
}

/** Global Privacy Control: a browser that asks not to have its data shared has already answered. */
export const refusesSharing = (req: Request) => req.headers.get('sec-gpc') === '1';

export function readAdChoice(req: Request, rootDomain?: string | null): AdChoice | null {
  const https = isHttps(req);
  const v = https
    ? (rootDomain === null || (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
      ? readCookie(req, '__Host-' + AD_COOKIE)
      : (readCookie(req, '__Secure-' + AD_COOKIE) || readCookie(req, '__Host-' + AD_COOKIE)))
    : readCookie(req, AD_COOKIE);
  if (!v) return null;
  if (v === 'no') return { choice: 'no' };
  if (v === 'yes') return { choice: 'yes', ad: null };
  try { const ad = parseAdClick(JSON.parse(new TextDecoder().decode(unb64(v)))); return ad ? { choice: 'yes', ad } : null; } catch { return null; }
}

/** The Set-Cookie header that keeps the choice, shared by the play and creator sites (sign-up can be on either). */
export function adChoiceCookie(env: Env, req: Request, c: AdChoice): string {
  const value = c.choice === 'no' ? 'no' : c.ad ? b64u(new TextEncoder().encode(JSON.stringify(c.ad))) : 'yes';
  const url = new URL(req.url), host = url.hostname.toLowerCase(), https = isHttps(req), sites = resolveSiteOrigins(env, url), root = sites.rootDomain;
  const isSbx = typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox';
  const shared = !isSbx && https && root && (host === root.slice(1) || host.endsWith(root));
  const hostOnly = https && (isSbx || (sites.split && !root));
  const prefix = https ? (hostOnly ? '__Host-' : '__Secure-') : '';
  return `${prefix}${AD_COOKIE}=${value}; ${shared ? `Domain=${root}; ` : ''}Path=/; HttpOnly; SameSite=Lax; Max-Age=${CLICK_DAYS * 86400}${https ? '; Secure' : ''}`;
}

// ---- the account's ad click ---------------------------------------------------------------------------------------------
export async function saveAttribution(env: Env, userId: string, ad: AdClick): Promise<void> {
  await env.DB.prepare(`INSERT INTO ad_attribution (user_id, network, click_id, utm_source, utm_medium, utm_campaign, utm_content, landed_at, consent_at, consent_age)
    VALUES (?, 'reddit', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, network) DO UPDATE SET click_id = excluded.click_id, utm_source = excluded.utm_source, utm_medium = excluded.utm_medium,
      utm_campaign = excluded.utm_campaign, utm_content = excluded.utm_content, landed_at = excluded.landed_at, consent_at = excluded.consent_at, consent_age = excluded.consent_age
      WHERE excluded.landed_at > ad_attribution.landed_at`)
    .bind(userId, ad.click, ad.source ?? null, ad.medium ?? null, ad.campaign ?? null, ad.content ?? null, ad.landed, ad.consent, ad.age).run();
}
/** Everything kept for ad measurement about an account: consent withdrawn, or the account deleted. */
export const forgetAdStmts = (db: D1Database, userId: string): D1PreparedStatement[] => [
  db.prepare('DELETE FROM ad_attribution WHERE user_id = ?').bind(userId),
  db.prepare('DELETE FROM ad_events WHERE user_id = ?').bind(userId),
];

/** The agreed ad click this browser carries, as text for the sign-up link's row; null when there is none. Never throws. */
export async function adForSignup(env: Env, req: Request): Promise<string | null> {
  try {
    if (refusesSharing(req)) return null;
    const sites = resolveSiteOrigins(env, new URL(req.url));
    const c = readAdChoice(req, sites.split ? sites.rootDomain : undefined);
    if (c?.choice !== 'yes' || !c.ad || !adsOn(env, await getSettings(env))) return null;
    return JSON.stringify(c.ad);
  } catch (e) { console.error('ad click not read', (e as Error).message); return null; }
}
/**
 * A sign-in: the account takes the ad click this browser agreed to share, or the one its sign-up link carried. Returns
 * the cookie to set (the choice without the click, so the next account signing in here never inherits it), or null.
 * Best effort: measuring an ad never gets in the way of signing in.
 */
export async function attachAdClick(env: Env, req: Request, userId: string, fromLink: string | null = null): Promise<string | null> {
  try {
    const sites = resolveSiteOrigins(env, new URL(req.url));
    const c = readAdChoice(req, sites.split ? sites.rootDomain : undefined);
    if ((c?.choice !== 'yes' || !c.ad) && !fromLink) return null;
    if (refusesSharing(req) || c?.choice === 'no' || !adsOn(env, await getSettings(env))) return null;
    const linked = fromLink ? parseAdClick(JSON.parse(fromLink)) : null;
    if (linked) await saveAttribution(env, userId, linked);
    if (c?.choice !== 'yes' || !c.ad) return null;
    await saveAttribution(env, userId, c.ad);
    return adChoiceCookie(env, req, { choice: 'yes', ad: null });
  } catch (e) { console.error('ad click not attached', (e as Error).message); return null; }
}

// ---- recording conversions (the scheduled job) ----------------------------------------------------------------------------
/**
 * Finds the conversions of accounts with an agreed ad click and records each one once. A conversion counts when it
 * happened after the click, within the click window, and is still young enough to send. Reads the business tables only.
 */
export async function collectAdEvents(env: Env, t = now()): Promise<number> {
  const db = env.DB, oldest = t - SEND_WITHIN_MS;
  const insert = (kind: AdKind, ref: string, value: string, at: string, from: string) => db.prepare(
    `INSERT OR IGNORE INTO ad_events (id, network, kind, user_id, ref, click_id, utm_campaign, value_cents, occurred_at, next_at, created_at)
     SELECT 'reddit:${kind}:' || ${ref}, 'reddit', '${kind}', a.user_id, ${ref}, a.click_id, a.utm_campaign, ${value}, ${at}, ?1, ?1
     FROM ad_attribution a JOIN users u ON u.id = a.user_id AND u.status = 'active' AND u.role != 'admin' ${from}
     WHERE a.network = 'reddit' AND ${at} >= a.landed_at AND ${at} <= a.landed_at + ${CLICK_DAYS * DAY} AND ${at} > ?2 AND ${at} <= ?1`).bind(t, oldest);
  const firstPlay = "(SELECT MIN(pl.started_at) FROM plays pl WHERE pl.user_id = a.user_id AND pl.env = 'live' AND pl.kind = 'player' AND pl.counted = 1)";
  const firstPublish = '(SELECT MIN(p.published_at) FROM projects p WHERE p.owner_id = a.user_id AND p.published_at IS NOT NULL)';
  // a real card payment in US dollars that still stands; a gift counts for the friend who paid
  const paid = "x.provider = 'stripe' AND x.status = 'paid' AND LOWER(x.currency) = 'usd'";
  const rs = await db.batch([
    insert('sign_up', 'u.id', 'NULL', 'u.created_at', ''),
    insert('first_play', 'u.id', 'NULL', firstPlay, ''),
    insert('first_publish', 'u.id', 'NULL', firstPublish, ''),
    insert('purchase', 'x.id', 'x.price_cents', 'x.created_at', `JOIN purchases x ON x.user_id = a.user_id AND x.gifted_by IS NULL AND x.duplicate = 0 AND x.price_cents > 0 AND ${paid}`),
    insert('purchase', 'x.id', 'x.price_cents', 'x.created_at', `JOIN purchases x ON x.gifted_by = a.user_id AND x.duplicate = 0 AND x.price_cents > 0 AND ${paid}`),
    insert('purchase', 'x.id', 'x.price_cents', 'x.created_at', `JOIN skill_purchases x ON x.user_id = a.user_id AND x.price_cents > 0 AND ${paid}`),
    insert('purchase', 'x.id', 'x.amount_cents', 'x.created_at', `JOIN payments x ON x.user_id = a.user_id AND x.kind = 'creator_fee' AND x.amount_cents > 0 AND ${paid}`),
  ]);
  return rs.reduce((n, r) => n + (r.meta.changes || 0), 0);
}

// ---- sending to Reddit ------------------------------------------------------------------------------------------------------
interface AdEventRow { id: string; kind: AdKind; click_id: string; value_cents: number | null; occurred_at: number; attempts: number; email: string }

/**
 * Reddit's name for each conversion. A campaign can be optimised for PageVisit, AddToCart, Purchase, Lead and SignUp only,
 * never for a custom event, so a first published game (the strongest creator signal) goes as Lead.
 */
const REDDIT_TYPE: Record<AdKind, { tracking_type: string; custom_event_name?: string }> = {
  sign_up: { tracking_type: 'SIGN_UP' },
  first_play: { tracking_type: 'CUSTOM', custom_event_name: 'FirstPlay' },
  first_publish: { tracking_type: 'LEAD' },
  purchase: { tracking_type: 'PURCHASE' },
};

/** Reddit's canonical form of an email before hashing: lowercase, no +alias, no dots in the name, on every domain. */
export function redditEmail(email: string): string {
  const e = email.trim().toLowerCase(), at = e.lastIndexOf('@');
  if (at <= 0) return e;
  return e.slice(0, at).split('+')[0].replace(/\./g, '') + e.slice(at);
}

export async function redditEvent(r: Pick<AdEventRow, 'id' | 'kind' | 'click_id' | 'value_cents' | 'occurred_at' | 'email'>, origin: string) {
  return {
    event_at: r.occurred_at,                    // v3 of the API: milliseconds
    action_source: 'WEBSITE',
    event_source_url: origin + '/',             // the site alone, never the page
    type: REDDIT_TYPE[r.kind],
    ...(r.click_id ? { click_id: r.click_id } : {}),
    user: { email: await sha256(redditEmail(r.email)) },
    metadata: {
      conversion_id: await sha256(r.id),        // the same on every retry, and says nothing about our ids
      ...(r.value_cents ? { value: r.value_cents / 100, currency: 'USD', item_count: 1 } : {}),
    },
  };
}

type SendResult = { ok: true } | { ok: false; status: number; retryAfterMs: number; detail: string };
async function postReddit(keys: { pixel: string; token: string }, events: unknown[], testId?: string, env?: Env): Promise<SendResult> {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && env) {
    return (await import('./sandbox/mocks')).mockSandboxPostReddit(env, keys, events, testId);
  }
  let res: Response;
  try {
    res = await fetch(`https://ads-api.reddit.com/api/v3/pixels/${encodeURIComponent(keys.pixel)}/conversion_events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${keys.token}`, 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'HearthCade-Conversions/1.0' },
      body: JSON.stringify({ data: { ...(testId ? { test_id: testId } : {}), events } }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) { return { ok: false, status: 0, retryAfterMs: 0, detail: (e as Error).name === 'TimeoutError' ? 'timed out' : 'network error' }; }
  if (res.ok) { await res.body?.cancel().catch(() => {}); return { ok: true }; }
  const after = res.headers.get('retry-after') || '', wait = /^\d+$/.test(after) ? Number(after) * 1000 : Math.max(0, (Date.parse(after) || 0) - now());
  return { ok: false, status: res.status, retryAfterMs: Math.min(wait, DAY), detail: (await res.text().catch(() => '')).replaceAll(keys.token, '…').slice(0, 300) };
}

const marks = (n: number) => Array(n).fill('?').join(',');
/** D1 takes at most 100 bound values a statement. */
const chunks = <T>(l: T[], n = 80) => Array.from({ length: Math.ceil(l.length / n) }, (_, i) => l.slice(i * n, i * n + n));

/**
 * Sends the due events in one batch. A 429 waits as long as Reddit asks; a server or network error backs off; a refused
 * batch is split until the bad event stands alone, so one bad record never holds up the rest. A refused token or pixel
 * throws after putting the events back, which reaches the admins as a failed job.
 */
export async function sendAdEvents(env: Env, keys: { pixel: string; token: string }, t = now()): Promise<{ sent: number; dead: number; waiting: number }> {
  const db = env.DB, out = { sent: 0, dead: 0, waiting: 0 };
  await db.batch([
    // a run that died while sending: Reddit knows the event by its conversion_id, so it is safe to send again
    db.prepare("UPDATE ad_events SET status = 'pending', attempts = attempts + 1 WHERE status = 'sending' AND next_at <= ?").bind(t),
    db.prepare("UPDATE ad_events SET status = 'skipped', click_id = '', error = 'too old to send' WHERE status = 'pending' AND occurred_at <= ?").bind(t - SEND_WITHIN_MS),
    // refunded or disputed before it was sent: nothing to report
    db.prepare(`UPDATE ad_events SET status = 'skipped', click_id = '', error = 'no longer paid' WHERE status = 'pending' AND kind = 'purchase'
      AND NOT EXISTS (SELECT 1 FROM purchases x WHERE x.id = ad_events.ref AND x.status = 'paid')
      AND NOT EXISTS (SELECT 1 FROM skill_purchases x WHERE x.id = ad_events.ref AND x.status = 'paid')
      AND NOT EXISTS (SELECT 1 FROM payments x WHERE x.id = ad_events.ref AND x.status = 'paid')`),
  ]);
  const claimed = (await db.prepare(`UPDATE ad_events SET status = 'sending', next_at = ?1 WHERE status = 'pending' AND id IN (
      SELECT id FROM ad_events WHERE status = 'pending' AND next_at <= ?2 ORDER BY next_at, occurred_at LIMIT ${BATCH}) RETURNING id`)
    .bind(t + SENDING_LEASE_MS, t).all<{ id: string }>()).results.map((r) => r.id);
  if (!claimed.length) return out;
  const rows: AdEventRow[] = [];
  for (const ids of chunks(claimed)) {
    // the address is read when it is sent, never stored with the event; a closed or suspended account sends nothing
    rows.push(...(await db.prepare(`SELECT e.id, e.kind, e.click_id, e.value_cents, e.occurred_at, e.attempts, u.email FROM ad_events e
      JOIN users u ON u.id = e.user_id AND u.status = 'active' WHERE e.id IN (${marks(ids.length)})`).bind(...ids).all<AdEventRow>()).results);
  }
  const found = new Set(rows.map((r) => r.id)), gone = claimed.filter((id) => !found.has(id));
  const finish = async (ids: string[], status: 'sent' | 'dead' | 'skipped', error: string | null) => {
    for (const c of chunks(ids)) await db.prepare(`UPDATE ad_events SET status = ?, sent_at = ?, error = ?, click_id = '' WHERE status = 'sending' AND id IN (${marks(c.length)})`).bind(status, status === 'sent' ? t : null, error, ...c).run();
  };
  if (gone.length) await finish(gone, 'skipped', 'account closed');

  const later = async (list: AdEventRow[], waitMs: number, error: string, count = true) => {
    const dead = count ? list.filter((r) => r.attempts + 1 >= MAX_ATTEMPTS) : [], keep = list.filter((r) => !dead.includes(r));
    if (dead.length) { await finish(dead.map((r) => r.id), 'dead', error); out.dead += dead.length; }
    for (const c of chunks(keep)) await db.batch(c.map((r) => db.prepare("UPDATE ad_events SET status = 'pending', attempts = ?, next_at = ?, error = ? WHERE id = ? AND status = 'sending'")
      .bind(r.attempts + (count ? 1 : 0), t + Math.max(waitMs, count ? Math.min(2 ** r.attempts * 10 * 60_000, 12 * 3600_000) : 0), error, r.id)));
    out.waiting += keep.length;
  };
  const origin = env.PUBLIC_ORIGIN || 'https://hearthcade.com';
  // work left to send; a batch that is refused goes back on it as two halves
  const queue: AdEventRow[][] = rows.length ? [rows] : [];
  let stop: string | null = null;
  while (queue.length) {
    const list = queue.shift()!;
    const r = await postReddit(keys, await Promise.all(list.map((x) => redditEvent(x, origin))), undefined, env);
    if (r.ok) { await finish(list.map((x) => x.id), 'sent', null); out.sent += list.length; continue; }
    const error = `${r.status || 'no answer'}: ${r.detail}`.slice(0, 300);
    if (r.status === 429) { await later([list, ...queue].flat(), Math.max(r.retryAfterMs, 60_000), error, false); break; }
    if (r.status === 401 || r.status === 403 || r.status === 404) { await later([list, ...queue].flat(), 3600_000, error, false); stop = error; break; }
    if (r.status >= 400 && r.status < 500 && r.status !== 408) {
      if (list.length === 1) { await finish([list[0].id], 'dead', error); out.dead++; }
      else { const mid = Math.ceil(list.length / 2); queue.unshift(list.slice(0, mid), list.slice(mid)); }
      continue;
    }
    await later([list, ...queue].flat(), r.retryAfterMs, error); break;
  }
  if (stop) throw new Error(`Ad conversions were refused: check the ad pixel ID and the conversion token. ${stop}`);
  return out;
}

/** The scheduled job. Does nothing at all, not even a read of the business tables, while ad measurement is off. */
export async function runAdEvents(env: Env, t = now()): Promise<{ recorded: number; sent: number; dead: number; waiting: number } | null> {
  const s = await getSettings(env), keys = redditKeys(env, s);
  if (!keys || !adsOn(env, s)) return null;
  const recorded = await collectAdEvents(env, t);
  return { recorded, ...(await sendAdEvents(env, keys, t)) };
}

/** Clicks past their window and old report rows (daily cleanup). */
export const adCleanupStmts = (db: D1Database, t = now()): D1PreparedStatement[] => [
  db.prepare('DELETE FROM ad_attribution WHERE landed_at < ?').bind(t - CLICK_DAYS * DAY),
  db.prepare('DELETE FROM ad_events WHERE created_at < ?').bind(t - EVENT_KEEP_DAYS * DAY),
];

// ---- the admin's view ----------------------------------------------------------------------------------------------------------
/** One made-up sign-up sent to Reddit's Event Testing page (it needs the test ID shown there). No real person is in it. */
export async function sendTestEvent(env: Env, testId: string): Promise<{ ok: boolean; status: number; detail: string }> {
  const keys = redditKeys(env, await getSettings(env));
  if (!keys) return { ok: false, status: 0, detail: 'not_configured' };
  const t = now(), r = await postReddit(keys, [await redditEvent({ id: `test:${t}`, kind: 'sign_up', click_id: '', value_cents: null, occurred_at: t, email: 'test@example.com' }, env.PUBLIC_ORIGIN || 'https://hearthcade.com')], testId, env);
  return r.ok ? { ok: true, status: 200, detail: '' } : { ok: false, status: r.status, detail: r.detail };
}

export async function adsReport(env: Env, t = now()) {
  const s = await getSettings(env), db = env.DB;
  const [campaigns, health] = await Promise.all([
    // refunds are read from the purchases themselves: Reddit has no way to take a conversion back
    db.prepare(`SELECT COALESCE(e.utm_campaign, '') AS campaign,
        SUM(e.kind = 'sign_up') AS sign_ups, SUM(e.kind = 'first_play') AS first_plays, SUM(e.kind = 'first_publish') AS first_publishes, SUM(e.kind = 'purchase') AS purchases,
        SUM(CASE WHEN e.kind = 'purchase' AND (EXISTS (SELECT 1 FROM purchases x WHERE x.id = e.ref AND x.status = 'paid') OR EXISTS (SELECT 1 FROM skill_purchases x WHERE x.id = e.ref AND x.status = 'paid')
          OR EXISTS (SELECT 1 FROM payments x WHERE x.id = e.ref AND x.status = 'paid')) THEN e.value_cents ELSE 0 END) AS revenue_cents
      FROM ad_events e WHERE e.occurred_at > ? GROUP BY 1 ORDER BY sign_ups DESC, purchases DESC LIMIT 100`).bind(t - 90 * DAY).all<Record<string, number | string>>(),
    db.prepare("SELECT SUM(status IN ('pending', 'sending')) AS waiting, SUM(status = 'sent') AS sent, SUM(status = 'dead') AS dead FROM ad_events").first<{ waiting: number | null; sent: number | null; dead: number | null }>(),
  ]);
  return {
    on: adsOn(env, s), pixel: !!String(s.reddit_pixel_id || '').trim(), token: !!env.REDDIT_CONVERSIONS_TOKEN, policy: AD_POLICY.published,
    campaigns: campaigns.results, events: { waiting: health?.waiting || 0, sent: health?.sent || 0, dead: health?.dead || 0 },
  };
}

// Identity checks: a document and a selfie, run by Didit (docs/identity-checks.md). The creator starts a check from
// Earnings; the Worker creates a Didit session for them (vendor_data = their user id) and sends them to its page. Didit
// reports the outcome by webhook; the Worker never trusts the webhook body: it reads the session's decision from Didit's
// API and applies that. One approved check passes both the basic identity check (identity_status) and the document and
// selfie check (tier2_status) on the creator's payout profile.
//
// Kept here: the outcome, the document's issuing country and type, whether the name matched the legal payee name, and
// identity_ref, a keyed hash of the document's issuing country and number (never the number, the date of birth or any
// image). identity_ref is the profile's tier2_ref, so the risk ban list (src/risk.ts) recognises the same document on
// another account. Didit's own face search catches the same face under another document: the workflow sends such a
// session to review, and a banned creator's face and document go on Didit's blocklist (blocklistCreator).
//
// Never approved automatically, sent to an admin instead: a document already verified on another account, a banned
// identity, a name that differs from the legal payee name, a decision without a document number (live), or a payee
// changed after the check started. Nothing here rejects automatically except Didit's own decline.
import { AppError, type Env } from './env';
import { hmacHex, now, rid, safeEqual } from './util';
import { moneyAlertMail, notifyAdmins } from './mail';
import { aiNameMatch, screenCreator } from './sanctions';
import { hasNonLatin, transliterateToLatin, transliterationVariants } from './sanctions-core';
import { wiseMode } from './wise';
import { keyMode as stripeKeyMode } from './stripe-sandbox';
import type {} from './sandbox/stage';

export const DIDIT_API_DEFAULT = 'https://verification.didit.me';
/** checks a creator may start in 30 days (each live check is billed) */
export const CHECKS_PER_30_DAYS = 5;
/** a started check's link is offered again for this long (Didit's default session life is 7 days) */
const REUSE_MS = 6 * 86400000;
/** how often a creator's page may ask Didit for the state of a check that has no outcome yet */
const REFRESH_MS = 60000;

export type CheckStatus = 'started' | 'approved' | 'review' | 'declined' | 'expired' | 'abandoned';
export interface IdentityCheck {
  session_id: string; user_id: string; status: CheckStatus; url: string | null; reason: string | null;
  doc_country: string | null; doc_type: string | null; name_match: number | null; identity_ref: string | null;
  duplicate_of: string | null; environment: string | null; payee: string | null;
  transliterated_doc_name?: string | null;
  created_at: number; updated_at: number; decided_at: number | null;
}

export const identityReady = (env: Env) => !!(env.DIDIT_API_KEY && env.DIDIT_WORKFLOW_ID && env.IDENTITY_REF_KEY);

/** A call to Didit's API. Didit answers 429 when its rate limit is reached; the caller sees a short "try again". */
export async function didit<T = any>(env: Env, method: 'GET' | 'POST', path: string, body?: unknown, idem?: string): Promise<T> {
  if (!env.DIDIT_API_KEY) throw new AppError(503, 'Identity checks are not available yet.', 'identity_unavailable');
  let res: Response;
  try {
    const sbxFault = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
      ? await (await import('./sandbox/mocks')).maybeSandboxTier1Fault(env, 'didit')
      : null;
    res = sbxFault ?? await fetch(`${(env.DIDIT_API_BASE || DIDIT_API_DEFAULT).replace(/\/+$/, '')}${path}`, {
      method,
      headers: { 'x-api-key': env.DIDIT_API_KEY, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(idem ? { 'Idempotency-Key': idem } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    console.error(JSON.stringify({ event: 'didit_unreachable', path: path.replace(/[0-9a-f-]{36}/g, ':id'), detail: String((e as Error)?.message || e).slice(0, 200) }));
    throw new AppError(502, 'The identity check could not be reached. Try again later.', 'identity_upstream');
  }
  const text = await res.text();
  if (res.status === 429) throw new AppError(503, 'Identity checks are busy. Try again in a minute.', 'identity_busy');
  if (!res.ok) {
    console.error(JSON.stringify({ event: 'didit_error', path: path.replace(/[0-9a-f-]{36}/g, ':id'), status: res.status, body: text.slice(0, 300) }));
    throw new AppError(502, 'The identity check could not be reached. Try again later.', 'identity_upstream');
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** The payee an identity check is for: a check started for one payee never approves another (setProfile resets). */
export const payeeKey = (p: { legal_name: string; country: string }) => `${p.country}|${p.legal_name}`;

/** Names compared as words, handling swapped surname/given-name order and optional middle names. */
export function nameMatches(doc: string | null | undefined, legal: string | null | undefined): boolean {
  const words = (x: string | null | undefined) => String(x || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const a = words(doc), b = words(legal);
  if (!a.length || !b.length) return false;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s.length === 1) return l.length === 1 && s[0] === l[0];
  if (s.length / l.length < 0.5) return false;
  const used = new Set<number>();
  for (const w of s) {
    const idx = l.findIndex((x, j) => !used.has(j) && x === w);
    if (idx < 0) return false;
    used.add(idx);
  }
  return true;
}

/** Didit's session status as stored here. */
export function mapStatus(s: unknown): CheckStatus {
  switch (String(s || '')) {
    case 'Approved': return 'approved';
    case 'Declined': return 'declined';
    case 'In Review': return 'review';
    case 'Expired': return 'expired';
    case 'Abandoned': return 'abandoned';
    default: return 'started';   // Not Started, In Progress, Resubmitted ...
  }
}

export async function latestCheck(env: Env, userId: string): Promise<IdentityCheck | null> {
  return await env.DB.prepare('SELECT * FROM identity_checks WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(userId).first<IdentityCheck>();
}

/** What the creator sees of their latest check: its state and when, never the reason an admin reads. */
export function checkView(c: IdentityCheck | null) {
  return c ? { status: c.status, started_at: c.created_at, updated_at: c.updated_at, decided_at: c.decided_at } : null;
}

/** Starts a check for the creator (or offers again the one they started and have not finished). */
export async function startCheck(env: Env, userId: string, o: { lang?: string; returnTo?: string } = {}): Promise<{ url: string; session_id: string; reused: boolean }> {
  if (!identityReady(env)) throw new AppError(503, 'Identity checks are not available yet.', 'identity_unavailable');
  const p = await env.DB.prepare('SELECT legal_name, country, identity_status, tier2_status, tax_status, tax_form_ref FROM payout_profiles WHERE user_id = ?').bind(userId)
    .first<{ legal_name: string; country: string; identity_status: string; tier2_status: string; tax_status: string; tax_form_ref: string | null }>();
  if (!p) throw new AppError(409, 'Add your payout details first.', 'payout_profile_required');
  if ((!p.tax_form_ref && p.tax_status !== 'approved') || p.tax_status === 'rejected') {
    throw new AppError(409, 'Complete your tax form before verifying your identity.', 'tax_form_required');
  }
  if (p.identity_status === 'approved' && p.tier2_status === 'approved') throw new AppError(409, 'Your identity is already confirmed.', 'identity_done');
  const last = await latestCheck(env, userId), t = now(), payee = payeeKey(p);
  if (last?.status === 'review' && last.payee === payee) throw new AppError(409, 'Your identity check is being reviewed. The result appears on your Earnings page.', 'identity_in_review');
  if (last?.status === 'started' && last.url && last.payee === payee && t - last.created_at < REUSE_MS) return { url: last.url, session_id: last.session_id, reused: true };
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM identity_checks WHERE user_id = ? AND created_at > ?').bind(userId, t - 30 * 86400000).first<{ n: number }>())?.n || 0;
  const bonus = (await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ? AND reset_at > ?').bind('idv_retry:' + userId, t).first<{ n: number }>())?.n || 0;
  if (n >= CHECKS_PER_30_DAYS + bonus) throw new AppError(429, 'You have started several identity checks recently. Contact support and we will help.', 'identity_limit');
  const s = await didit<{ session_id: string; url: string }>(env, 'POST', '/v3/session/', {
    workflow_id: env.DIDIT_WORKFLOW_ID,
    vendor_data: userId,
    ...(o.returnTo ? { callback: o.returnTo } : {}),
    language: String(o.lang || '').startsWith('zh') ? 'zh-CN' : 'en',
  });
  if (!s?.session_id || !s.url) throw new AppError(502, 'The identity check could not be started. Try again later.', 'identity_upstream');
  await env.DB.prepare("INSERT INTO identity_checks (session_id, user_id, status, url, payee, created_at, updated_at) VALUES (?, ?, 'started', ?, ?, ?, ?)")
    .bind(s.session_id, userId, s.url, payee, t, t).run();
  console.log(JSON.stringify({ event: 'identity_started', user: userId, session: s.session_id }));
  return { url: s.url, session_id: s.session_id, reused: false };
}

/** Grants one extra identity check attempt (valid for 30 days) for a creator who hit the self-service limit. */
export async function grantIdentityRetry(env: Env, adminId: string, userId: string, note: string): Promise<{ extra_attempts: number }> {
  const cleanNote = String(note || '').trim().slice(0, 300);
  if (!cleanNote) throw new AppError(400, 'Add a short note explaining why another identity check is allowed.', 'note_required');
  const exists = await env.DB.prepare('SELECT 1 FROM payout_profiles WHERE user_id = ?').bind(userId).first();
  if (!exists) throw new AppError(404, 'This creator has no payout details.', 'not_found');
  const t = now(), exp = t + 30 * 86400000;
  const r = await env.DB.prepare(
    `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET n = CASE WHEN reset_at < ?3 THEN 1 ELSE n + 1 END, reset_at = ?2
     RETURNING n`
  ).bind('idv_retry:' + userId, exp, t).first<{ n: number }>();
  console.log(JSON.stringify({ event: 'identity_retry_granted', user: userId, by: adminId, extra: r?.n || 1, note: cleanNote }));
  return { extra_attempts: r?.n || 1 };
}

/** The document's identity key: its issuing country and the person's national number, else the document number. */
async function documentRef(env: Env, iv: any): Promise<string | null> {
  const country = String(iv?.issuing_state || iv?.issuing_country || '').toUpperCase().trim();
  const num = String(iv?.personal_number || iv?.document_number || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!country || num.length < 4 || !env.IDENTITY_REF_KEY) return null;
  return 'idv:' + (await hmacHex(env.IDENTITY_REF_KEY, `doc|${country}|${num}`)).slice(0, 40);
}

/** Whether this deployment only moves test money (Wise sandbox or mock, no live Stripe key): the same test as
 *  src/payouts.ts fixturesAllowed, repeated here because payouts.ts imports this module. */
const testMoneyOnly = (env: Env) => { const w = wiseMode(env); return (w === 'sandbox' || w === 'mock') && stripeKeyMode(env) !== 'live'; };

/**
 * Applies a Didit decision (GET /v3/session/{id}/decision/) to the check and the creator's payout profile. Safe to run
 * again with the same decision: nothing changes the second time.
 */
export async function applyDecision(env: Env, d: any): Promise<{ status: CheckStatus | 'unknown'; changed: boolean }> {
  const sid = String(d?.session_id || '');
  const row = sid ? await env.DB.prepare('SELECT * FROM identity_checks WHERE session_id = ?').bind(sid).first<IdentityCheck>() : null;
  if (!row) return { status: 'unknown', changed: false };
  if (String(d.vendor_data || '') !== row.user_id) {
    console.error(JSON.stringify({ event: 'identity_vendor_mismatch', session: sid }));
    return { status: 'unknown', changed: false };
  }
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    const guards = await import('./sandbox/guards');
    if (guards.isLiveDiditDecision(d)) {
      console.error(JSON.stringify({ event: 'sandbox_live_guard', vendor: 'didit', session: sid }));
      guards.assertSandboxDiditDecision(d);
    }
  }
  const envRaw = String(d.environment ?? '').trim().toLowerCase();
  const t = now(), env_ = envRaw === 'sandbox' ? 'sandbox' : envRaw === 'live' ? 'live' : null;
  let status = mapStatus(d.status), reason: string | null = null;
  const iv = Array.isArray(d.id_verifications) ? d.id_verifications.find((x: any) => x && (x.document_number || x.personal_number)) || d.id_verifications[0] : null;
  // a sandbox session finished by simulation carries no document: it gets a per-session reference, never a live one
  const ref = (await documentRef(env, iv)) || (env_ === 'sandbox' ? `idv:sandbox:${sid}` : null);
  const prof = await env.DB.prepare('SELECT legal_name, country, tier2_ref, tier2_status FROM payout_profiles WHERE user_id = ?').bind(row.user_id)
    .first<{ legal_name: string; country: string; tier2_ref: string | null; tier2_status: string }>();
  const docName = iv ? String(iv.full_name || [iv.first_name, iv.last_name].filter(Boolean).join(' ')).trim() : '';
  const rawDocCountry = iv?.issuing_state || iv?.issuing_country || iv?.document_country || null;
  const docCountry = rawDocCountry ? String(rawDocCountry).toUpperCase().trim().slice(0, 3) : null;
  let transliteratedDocName: string | null = null;
  // Every creator is an individual paid in their own legal name: missing docName on a live/document verification is
  // never auto-passed (nameMatch = 0 -> review); non-Latin docName is transliterated + checked with Workers AI name_match.
  let nameMatch: number | null = null;
  if (prof) {
    if (!docName) {
      nameMatch = env_ === 'sandbox' && !iv ? null : 0;
    } else if (hasNonLatin(docName)) {
      const tr = transliterateToLatin(docName);
      transliteratedDocName = tr.text || null;
      if (!tr.testable) {
        nameMatch = 0;
      } else {
        const ai = await aiNameMatch(env, { legalName: prof.legal_name, localName: docName, transliteratedName: tr.text });
        if (ai) nameMatch = ai.verdict === 'match' ? 1 : 0;
        else nameMatch = transliterationVariants(docName).some((v) => nameMatches(v, prof.legal_name)) ? 1 : 0;
      }
    } else {
      nameMatch = nameMatches(docName, prof.legal_name) ? 1 : 0;
    }
  }

  // the same person on another account: Didit's face search, the same document here, or a banned identity
  let duplicate: string | null = null;
  const same = d?.linked_records?.same_face?.best_match;
  if (same?.session_id) {
    const o = await env.DB.prepare('SELECT user_id FROM identity_checks WHERE session_id = ? AND user_id != ?').bind(String(same.session_id), row.user_id).first<{ user_id: string }>();
    if (o) duplicate = o.user_id;
  }
  if (!duplicate && same?.vendor_data && String(same.vendor_data) !== row.user_id) duplicate = String(same.vendor_data).slice(0, 80);
  if (!duplicate && ref) {
    const o = await env.DB.prepare("SELECT user_id FROM payout_profiles WHERE tier2_ref = ?1 AND user_id != ?2 UNION SELECT user_id FROM identity_checks WHERE identity_ref = ?1 AND user_id != ?2 AND status IN ('approved', 'review') LIMIT 1").bind(ref, row.user_id).first<{ user_id: string }>();
    if (o) duplicate = o.user_id;
  }
  const banned = ref ? await env.DB.prepare("SELECT creator_id FROM risk_bans WHERE kind = 'identity' AND value = ?").bind(ref).first<{ creator_id: string }>() : null;
  // anti-takeover guard: an account previously verified under another payee or another identity never auto-approves
  const prior = await env.DB.prepare(
    "SELECT payee, identity_ref FROM identity_checks WHERE user_id = ? AND status = 'approved' AND session_id != ? ORDER BY COALESCE(decided_at, updated_at) DESC, created_at DESC LIMIT 1"
  ).bind(row.user_id, sid).first<{ payee: string | null; identity_ref: string | null }>();
  const changedAfterApproval = prior && (
    (prior.identity_ref && ref && prior.identity_ref !== ref)
      ? 'a different identity was previously verified on this account'
      : (prior.payee && prior.payee !== row.payee)
        ? 'payee details changed after a previous identity verification'
        : null
  );

  if (status === 'approved') {
    // a sandbox result never passes identity on a deployment that pays real money (review 2026-12-19 A5): only a
    // misconfigured identity provider can send one there, and it goes to an admin instead. A result that does not say
    // it is live (no environment, or one not recognised) may be a sandbox one and goes to an admin the same way.
    reason = env_ === 'sandbox' && !testMoneyOnly(env) ? 'a sandbox identity result on a deployment that pays real money'
      : env_ !== 'live' && !testMoneyOnly(env) ? 'an identity result that does not say it is live, on a deployment that pays real money'
      : !prof ? 'no payout details'
      : payeeKey(prof) !== row.payee ? 'the payee changed after the check started'
      : banned ? 'this identity is on the ban list'
      : duplicate ? 'verified on another account'
      : !ref ? 'no document number in the result'
      : changedAfterApproval ? changedAfterApproval
      : nameMatch === 0 ? 'the name on the document differs from the legal payee name'
      : null;
    if (reason) status = 'review';
  } else if (status === 'review') {
    reason = banned ? 'this identity is on the ban list' : duplicate ? 'verified on another account' : 'sent to review by the identity check';
  } else if (status === 'declined') {
    const w = d?.decision_trace?.checks_not_passed;
    reason = Array.isArray(w) && w.length ? w.map((x: any) => String(x?.feature || x?.risk || x)).join(', ').slice(0, 200) : 'declined by the identity check';
  }

  const final = status === 'approved' || status === 'declined';
  // a decided check only moves to declined (an admin's later decision in the Didit console): a resent Approved never
  // undoes an admin's review here, and a check declined here stays declined
  // The check and the payout profile change in one batch (retest 2026-12-14: a Worker stopped between them left the check
  // declined and the profile still passed, and the replay below returned early). A replay also repairs a profile an
  // older interruption left behind.
  const decided = (row.status === 'approved' || row.status === 'declined') && (status !== 'declined' || row.status === 'declined');
  if (decided || (row.status === status && row.identity_ref === ref && row.reason === reason)) {
    if (row.status === 'declined' && row.identity_ref) await env.DB.batch([revokeStmt(env, row.user_id, row.identity_ref, t, row.decided_at)]);
    if (row.status === 'approved' && row.identity_ref) await env.DB.batch([approveStmt(env, row.user_id, row.identity_ref, row.payee, t, true)]);
    return { status: decided ? row.status : status, changed: false };
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE identity_checks SET status = ?, reason = ?, doc_country = ?, doc_type = ?, name_match = ?, identity_ref = ?, duplicate_of = ?, environment = ?,
        transliterated_doc_name = ?, url = CASE WHEN ? THEN NULL ELSE url END, updated_at = ?, decided_at = CASE WHEN ? THEN ? ELSE decided_at END WHERE session_id = ?`)
      .bind(status, reason, docCountry, iv?.document_type ? String(iv.document_type).slice(0, 40) : null, nameMatch,
        ref, duplicate, env_, transliteratedDocName, final || status === 'review' ? 1 : 0, t, final ? 1 : 0, t, sid),
    ...(status === 'approved' ? [approveStmt(env, row.user_id, ref!, row.payee, t)] : []),
    // a check that had passed and was later declined at Didit (an admin's decision there) takes the pass back
    ...(status === 'declined' && ref ? [revokeStmt(env, row.user_id, ref, t)] : []),
  ]);
  if (status === 'approved' && (transliteratedDocName || docCountry)) {
    await screenCreator(env, row.user_id, 'bind').catch(() => 0);
  }
  if (status === 'review' && row.status !== 'review') {
    await moneyAlertMail(env, 'An identity check needs a review', [`Creator ${row.user_id}: identity check ${sid} needs a look (${reason}).`, 'Open Admin > Payouts > Checks for this creator, or the session in the Didit console.']).catch(() => 0);
  }
  console.log(JSON.stringify({ event: 'identity_decision', user: row.user_id, session: sid, status, reason }));
  return { status, changed: true };
}

/** One approved check passes the identity check and the document and selfie check; eligibility follows the tax review.
 *  `repair`: only where the profile does not show this pass yet (a replay after an interruption).
 *  `decidedBy`: only when that check now stands approved by the decision made at `t`. Statements in a D1 batch run in
 *  order, so placed after the check's own guarded UPDATE this passes the profile only if that UPDATE took: a decline that
 *  landed in between (the check no longer in review) leaves the profile as it is. */
function approveStmt(env: Env, userId: string, ref: string, payee: string | null, t: number, repair = false, decidedBy?: string) {
  const sql = `UPDATE payout_profiles SET identity_status = 'approved', tier2_status = 'approved', tier2_ref = ?1, tier2_at = ?2,
      eligibility = CASE WHEN tax_status = 'approved' THEN 'approved' ELSE eligibility END,
      eligibility_source = CASE WHEN tax_status = 'approved' THEN 'review' ELSE eligibility_source END, updated_at = ?2
    WHERE user_id = ?3 AND (country || '|' || legal_name) = ?4${repair ? " AND COALESCE(tier2_status, '') NOT IN ('approved', 'rejected')" : ''}${decidedBy != null ? " AND EXISTS (SELECT 1 FROM identity_checks WHERE session_id = ?5 AND user_id = ?3 AND status = 'approved' AND decided_at = ?2)" : ''}`;
  return decidedBy != null ? env.DB.prepare(sql).bind(ref, t, userId, payee, decidedBy) : env.DB.prepare(sql).bind(ref, t, userId, payee);
}
/** A pass from this document taken back (declined later at Didit): holds payouts and payout-account linking without
 *  stopping paid game sales (eligibility drops from approved to pending, never rejected; sanchai, 2026-12-14). */
function revokeStmt(env: Env, userId: string, ref: string, t: number, decidedAt?: number | null) {
  // a replay (decidedAt set) never takes back a pass from a later check of the same document
  return env.DB.prepare(`UPDATE payout_profiles SET identity_status = 'rejected', tier2_status = 'rejected', tier2_at = ?1,
      eligibility = CASE WHEN eligibility = 'approved' THEN 'pending' ELSE eligibility END, updated_at = ?1
    WHERE user_id = ?2 AND tier2_ref = ?3 AND tier2_status = 'approved'
      AND NOT EXISTS (SELECT 1 FROM identity_checks WHERE user_id = ?2 AND identity_ref = ?3 AND status = 'approved' AND decided_at > ?4)`).bind(t, userId, ref, decidedAt ?? t);
}

/** Reads the decision from Didit and applies it. */
export async function refreshCheck(env: Env, sessionId: string) {
  const d = await didit(env, 'GET', `/v3/session/${encodeURIComponent(sessionId)}/decision/`);
  return applyDecision(env, d);
}

/** The creator's latest check, asking Didit again when it has no outcome yet and was not asked in the last minute. */
export async function creatorCheck(env: Env, userId: string) {
  let c = await latestCheck(env, userId);
  if (c && c.status === 'started' && identityReady(env) && now() - c.updated_at > REFRESH_MS) {
    await env.DB.prepare('UPDATE identity_checks SET updated_at = ? WHERE session_id = ? AND updated_at = ?').bind(now(), c.session_id, c.updated_at).run();
    await refreshCheck(env, c.session_id).catch((e) => console.warn('identity refresh failed', c!.session_id, (e as Error).message));
    c = await latestCheck(env, userId);
  }
  return c;
}

/**
 * An admin's decision on a check sent to review here (a duplicate, a name difference, a ban list hit). Approving uses the
 * document reference the check produced; a check without one is decided in the Didit console instead. Preserves the
 * original review reason alongside the admin decision and note for auditability.
 */
export async function decideCheck(env: Env, adminId: string, userId: string, sessionId: string, approve: boolean, note = ''): Promise<IdentityCheck> {
  const row = await env.DB.prepare('SELECT * FROM identity_checks WHERE session_id = ? AND user_id = ?').bind(sessionId, userId).first<IdentityCheck>();
  if (!row) throw new AppError(404, 'No such identity check for this creator.', 'not_found');
  if (row.status !== 'review') throw new AppError(409, 'This identity check is not waiting for review.', 'identity_state');
  const t = now(), cleanNote = String(note || '').trim().slice(0, 200);
  const verdict = `${approve ? 'approved' : 'declined'} by ${adminId}${cleanNote ? `: ${cleanNote}` : ' after review'}`;
  const combinedReason = (row.reason ? `${row.reason} | ${verdict}` : verdict).slice(0, 400);
  if (approve) {
    if (!row.identity_ref) throw new AppError(409, 'This check has no document reference. Decide it in the Didit console.', 'identity_no_ref');
    const banned = await env.DB.prepare("SELECT 1 FROM risk_bans WHERE kind = 'identity' AND value = ?").bind(row.identity_ref).first();
    if (banned) throw new AppError(409, 'This identity is on the ban list.', 'identity_banned');
    const [chkRes, profRes] = await env.DB.batch([
      env.DB.prepare("UPDATE identity_checks SET status = 'approved', reason = ?, decided_at = ?, updated_at = ? WHERE session_id = ? AND status = 'review' AND EXISTS (SELECT 1 FROM payout_profiles WHERE user_id = ? AND (country || '|' || legal_name) = ?)")
        .bind(combinedReason, t, t, sessionId, userId, row.payee),
      approveStmt(env, userId, row.identity_ref, row.payee, t, false, sessionId),
    ]);
    if (!chkRes.meta.changes || !profRes.meta.changes) throw new AppError(409, 'This identity check is not waiting for review.', 'identity_state');
  } else {
    await env.DB.batch([
      env.DB.prepare("UPDATE identity_checks SET status = 'declined', reason = ?, decided_at = ?, updated_at = ? WHERE session_id = ? AND status = 'review'").bind(combinedReason, t, t, sessionId),
      env.DB.prepare("UPDATE payout_profiles SET identity_status = 'rejected', tier2_status = 'rejected', tier2_at = ?, eligibility = CASE WHEN eligibility = 'approved' THEN 'pending' ELSE eligibility END, updated_at = ? WHERE user_id = ? AND (country || '|' || legal_name) = ?").bind(t, t, userId, row.payee),
    ]);
  }
  console.log(JSON.stringify({ event: 'identity_review', user: userId, session: sessionId, by: adminId, approve, ...(cleanNote ? { note: cleanNote } : {}) }));
  return (await env.DB.prepare('SELECT * FROM identity_checks WHERE session_id = ?').bind(sessionId).first<IdentityCheck>())!;
}

async function queueBlocklistRetry(env: Env, userId: string, kind: string, hash: string, error: string): Promise<void> {
  const t = now();
  const msg = String(error || 'blocklist write failed').slice(0, 300);
  try {
    const existing = await env.DB.prepare('SELECT id FROM blocklist_retries WHERE user_id = ? AND kind = ? AND hash = ? LIMIT 1')
      .bind(userId, kind, hash).first<{ id: string }>();
    if (!existing) {
      await env.DB.prepare('INSERT INTO blocklist_retries (id, user_id, kind, hash, attempts, next_at, last_error, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
        .bind('bl_' + rid(16), userId, kind, hash, t + 60_000, msg, t).run();
    }
  } catch (e) {
    console.error('blocklist_retries insert failed', userId, kind, (e as Error).message);
  }
  await notifyAdmins(env, {
    category: 'security',
    kind: 'blocklist_retry',
    subject: 'Identity blocklist write failed and was queued for retry',
    lines: [
      `Creator ${userId} (${kind}: ${hash}) could not be added to the identity blocklist.`,
      `Error: ${msg}`,
      'Queued in blocklist_retries for automatic 10-minute cron retry.',
    ],
    dedupeKey: `blocklist_retry:${userId}:${kind}:${hash}`,
    cooldownMs: 3600_000,
  }).catch(() => 0);
}

async function blocklistSession(env: Env, sessionId: string): Promise<{ ok: boolean; error?: string }> {
  let lastError = 'blocklist add failed';
  for (const items of [{ blocklist_face: true, blocklist_document: true }, { blocklist_face: true }, { blocklist_document: true }]) {
    // Didit refuses the whole call if one item is missing (a session without a document), so fall back to each alone
    try {
      await didit(env, 'POST', '/v3/blocklist/add/', { session_id: sessionId, ...items }, `ban:${sessionId}:${Object.keys(items).join(',')}`);
      return { ok: true };
    } catch (e) {
      lastError = (e as Error)?.message || String(e);
    }
  }
  return { ok: false, error: lastError };
}

/** Puts the face and document of a banned creator's checks on Didit's blocklist, so a new account with them is declined. */
export async function blocklistCreator(env: Env, creatorId: string): Promise<number> {
  if (!identityReady(env)) return 0;
  let rows: { session_id: string }[];
  try {
    rows = (await env.DB.prepare("SELECT session_id FROM identity_checks WHERE user_id = ? AND status IN ('approved', 'review')").bind(creatorId).all<{ session_id: string }>()).results;
  } catch (e) {
    await queueBlocklistRetry(env, creatorId, 'didit_creator', creatorId, (e as Error)?.message || String(e));
    return 0;
  }
  let n = 0;
  for (const r of rows) {
    const res = await blocklistSession(env, r.session_id);
    if (res.ok) n++;
    else await queueBlocklistRetry(env, creatorId, 'didit', r.session_id, res.error || 'blocklist add failed');
  }
  return n;
}

/** Drains failed identity blocklist writes from blocklist_retries (called by the 10-minute cron). */
export async function drainBlocklistRetries(env: Env, max = 20): Promise<number> {
  if (!env.DB || !identityReady(env)) return 0;
  const t = now();
  const rows = (await env.DB.prepare('SELECT id, user_id, kind, hash, attempts FROM blocklist_retries WHERE next_at <= ? ORDER BY next_at ASC, created_at ASC LIMIT ?')
    .bind(t, Math.max(1, Math.min(100, max))).all<{ id: string; user_id: string; kind: string; hash: string; attempts: number }>()).results;
  let done = 0;
  for (const row of rows) {
    let ok = false;
    let errMsg = '';
    try {
      if (row.kind === 'didit') {
        const res = await blocklistSession(env, row.hash);
        ok = res.ok;
        errMsg = res.error || '';
      } else if (row.kind === 'didit_creator') {
        const sessions = (await env.DB.prepare("SELECT session_id FROM identity_checks WHERE user_id = ? AND status IN ('approved', 'review')").bind(row.user_id).all<{ session_id: string }>()).results;
        ok = true;
        for (const s of sessions) {
          const res = await blocklistSession(env, s.session_id);
          if (!res.ok) { ok = false; errMsg = res.error || ''; }
        }
      }
    } catch (e) {
      ok = false;
      errMsg = (e as Error)?.message || String(e);
    }
    if (ok) {
      await env.DB.prepare('DELETE FROM blocklist_retries WHERE id = ?').bind(row.id).run();
      done++;
    } else {
      const nextAttempts = (row.attempts || 0) + 1;
      const delay = Math.min(6 * 3600_000, 60_000 * (2 ** Math.min(10, row.attempts || 0)));
      await env.DB.prepare('UPDATE blocklist_retries SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?')
        .bind(nextAttempts, t + delay, errMsg.slice(0, 300), row.id).run();
      if (nextAttempts === 8) {
        await notifyAdmins(env, {
          category: 'security',
          kind: 'blocklist_retry_stuck',
          subject: 'Identity blocklist retry still failing after 8 attempts',
          lines: [`Retry ${row.id} for creator ${row.user_id} (${row.kind}: ${row.hash}) failed 8 times: ${errMsg.slice(0, 200)}`],
          dedupeKey: `blocklist_stuck:${row.id}`,
          cooldownMs: 24 * 3600_000,
        }).catch(() => 0);
      }
    }
  }
  return done;
}

/**
 * A Didit webhook delivery. Signed deliveries are checked against DIDIT_WEBHOOK_SECRET (X-Signature: HMAC-SHA256 of the
 * raw body, and X-Timestamp within 5 minutes). Fails closed when DIDIT_WEBHOOK_SECRET is missing.
 */
export async function webhookSession(
  env: Env,
  raw: string,
  headers: { signature?: string | null; timestamp?: string | null },
): Promise<{ ok: boolean; session: string | null; ignored?: 'session' | 'environment' }> {
  if (!env.DIDIT_WEBHOOK_SECRET) {
    console.error(JSON.stringify({ event: 'didit_webhook_secret_missing' }));
    return { ok: false, session: null };
  }
  const ts = Number(headers.timestamp || 0);
  if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) return { ok: false, session: null };
  const want = await hmacHex(env.DIDIT_WEBHOOK_SECRET, raw);
  if (!headers.signature || !safeEqual(want, headers.signature.toLowerCase())) return { ok: false, session: null };
  let e: any;
  try { e = JSON.parse(raw || '{}'); } catch { return { ok: false, session: null }; }
  const sid = String(e?.session_id || '');
  if (!sid) return { ok: true, session: null };
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    if ((await import('./sandbox/guards')).isLiveDiditDecision(e)) {
      console.error(JSON.stringify({ event: 'sandbox_live_guard', vendor: 'didit_webhook', session: sid.slice(0, 64) }));
      return { ok: true, session: null, ignored: 'environment' };
    }
  }
  if (!/^[0-9a-f-]{36}$/i.test(sid)) return { ok: true, session: null };
  const known = await env.DB.prepare('SELECT 1 FROM identity_checks WHERE session_id = ?').bind(sid).first();
  return { ok: true, session: known ? sid : null };
}

/** Checks that have had no outcome for a while: asked again from the scheduled job, a few each run. */
export async function refreshStale(env: Env, max = 20): Promise<number> {
  if (!identityReady(env)) return 0;
  const t = now();
  const rows = (await env.DB.prepare("SELECT session_id FROM identity_checks WHERE status IN ('started', 'review') AND updated_at < ? AND created_at > ? ORDER BY updated_at LIMIT ?")
    .bind(t - 15 * 60000, t - 10 * 86400000, max).all<{ session_id: string }>()).results;
  let n = 0;
  for (const r of rows) {
    await env.DB.prepare('UPDATE identity_checks SET updated_at = ? WHERE session_id = ?').bind(t, r.session_id).run();
    if ((await refreshCheck(env, r.session_id).catch(() => null))?.changed) n++;
  }
  return n;
}

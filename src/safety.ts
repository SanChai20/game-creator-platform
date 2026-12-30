// Account safety track (creator risk model design §8.4). A takeover looks like this, within 72 hours: a sign-in from a
// network and a device the account has not used before, a change to how the account signs in (its email, two-step
// verification, a passkey), and then a request to open, change or enter the selling account, where the creator's money and
// bank details are. That request waits, and the creator is asked "Was this you?" at the address on file and at the earlier
// one. Yes ends the wait: with a second factor the account had before the changes began, or from the link emailed to the
// address it had then, so whoever made the changes cannot answer for the owner. No locks the way into the selling account,
// takes back the sign-in methods, email address and agent access of that time, and ends sessions until an admin has
// checked. Sales go on meanwhile: buyers pay the creator's own account. The emergency link in the email says no for a week,
// even after a yes. This never touches the risk level and is never called a risk matter.
import { AppError, type Env } from './env';
import { now, safeEqual } from './util';
import { stopWorkbench } from './norulo';
import { moneyAlertMail, safetyCheckMail, safetyEmergencySig, safetyYesSig } from './mail';
import { disableTwoFactor } from './two-factor';

const H72 = 72 * 3600000, EMERGENCY_MS = 7 * 86400000;
type Check = { id: string; user_id: string; status: string; created_at: number; since: number | null };
const sinceOf = (c: Pick<Check, 'created_at' | 'since'>) => c.since ?? c.created_at - H72;

/** Records a change to how an account signs in. */
export async function recordSecurity(env: Env, userId: string, kind: 'email_changed' | 'two_factor_on' | 'two_factor_off' | 'passkey_added' | 'passkey_removed', oldEmail: string | null = null, at = now()): Promise<void> {
  await env.DB.prepare('INSERT INTO account_security (user_id, at, kind, old_email) VALUES (?, ?, ?, ?)').bind(userId, at, kind, oldEmail).run();
}

/** When the takeover pattern holds for this account now (what comes before the request for the selling account), the time
 *  its window began; otherwise null. */
export async function takeoverPattern(env: Env, userId: string, at = now()): Promise<number | null> {
  const since = at - H72;
  // a sign-in whose network and device were both new, on an account that had signed in before
  const fresh = await env.DB.prepare(`SELECT MIN(s.at) AS t FROM account_signins s WHERE s.user_id = ?1 AND s.at > ?2
      AND EXISTS (SELECT 1 FROM account_signins e WHERE e.user_id = ?1 AND e.at < s.at)
      AND NOT EXISTS (SELECT 1 FROM account_signins e WHERE e.user_id = ?1 AND e.at < s.at AND e.ip_hash = s.ip_hash)
      AND NOT EXISTS (SELECT 1 FROM account_signins e WHERE e.user_id = ?1 AND e.at < s.at AND e.ua_hash = s.ua_hash)`).bind(userId, since).first<{ t: number | null }>();
  if (!fresh?.t) return null;
  const sec = await env.DB.prepare('SELECT MIN(at) AS t FROM account_security WHERE user_id = ? AND at > ?').bind(userId, since).first<{ t: number | null }>();
  if (!sec?.t) return null;
  return Math.min(fresh.t, sec.t);
}

/**
 * Whether a request for the selling account must wait for the creator's answer: 'safety_hold' while a check is open (one is
 * opened, and the creator emailed, the first time the pattern is seen), 'safety_no' after they said it was not them, else
 * null.
 */
export async function safetyGate(env: Env, userId: string, at = now()): Promise<'safety_hold' | 'safety_no' | null> {
  if (await env.DB.prepare('SELECT 1 FROM users WHERE id = ? AND selling_locked_at IS NOT NULL').bind(userId).first()) return 'safety_no';
  // an open check stays open until it is answered, even once the events that raised it have left the 72-hour window
  if (await openSafetyCheck(env, userId)) return 'safety_hold';
  const start = await takeoverPattern(env, userId, at);
  if (start == null) return null;
  const c = await env.DB.prepare('SELECT id, status FROM safety_checks WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1').bind(userId, start).first<{ id: string; status: string }>();
  if (c?.status === 'yes' || c?.status === 'unlocked') return null;
  if (c?.status === 'no') return 'safety_no';
  if (!c) {
    const id = `sc_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    await env.DB.prepare("INSERT INTO safety_checks (id, user_id, created_at, status, since) VALUES (?, ?, ?, 'pending', ?)").bind(id, userId, at, start).run();
    await safetyCheckMail(env, userId, await earlierEmails(env, userId, start)).catch(() => 0);
  }
  return 'safety_hold';
}

/** The addresses the account signed in with since `since`, before each change; the first is the one it had then. */
async function earlierEmails(env: Env, userId: string, since: number): Promise<string[]> {
  return (await env.DB.prepare('SELECT old_email FROM account_security WHERE user_id = ? AND at >= ? AND old_email IS NOT NULL ORDER BY at').bind(userId, since).all<{ old_email: string }>()).results.map((r) => r.old_email);
}

/** Refuses a request to open, change or enter the selling account while a check is open or after a "no". */
export async function requireSafe(env: Env, userId: string): Promise<void> {
  const g = await safetyGate(env, userId);
  if (g === 'safety_no') throw new AppError(403, 'The way into your selling account is locked, because you told us someone else changed your account. Contact support to unlock it.', 'selling_locked');
  if (g) throw new AppError(409, 'Your account was changed from a new device. Answer "Was this you?" on the Sales page first.', 'safety_check');
}

/** The open check the creator is asked to answer, if any. */
export async function openSafetyCheck(env: Env, userId: string): Promise<{ id: string; created_at: number } | null> {
  return env.DB.prepare("SELECT id, created_at FROM safety_checks WHERE user_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1").bind(userId).first<{ id: string; created_at: number }>();
}

/**
 * Whether the account's second factors all date from before the changes this check asks about. One added since then may be
 * the intruder's own, and a sign-in does not record which factor confirmed it, so then only the emailed link says yes.
 */
export async function factorsPredate(env: Env, userId: string, id: string): Promise<boolean> {
  const c = await env.DB.prepare('SELECT created_at, since FROM safety_checks WHERE id = ? AND user_id = ?').bind(id, userId).first<Pick<Check, 'created_at' | 'since'>>();
  if (!c) return false;
  return !(await env.DB.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM account_security WHERE user_id = ?1 AND at >= ?2 AND kind IN ('two_factor_on', 'passkey_added'))
      OR EXISTS (SELECT 1 FROM passkeys WHERE user_id = ?1 AND created_at >= ?2) OR EXISTS (SELECT 1 FROM users WHERE id = ?1 AND totp_enabled_at >= ?2)`).bind(userId, sinceOf(c)).first());
}

/** Sends the check's email again, with its links. */
export async function resendSafetyMail(env: Env, userId: string, id: string): Promise<void> {
  const c = await env.DB.prepare("SELECT created_at, since FROM safety_checks WHERE id = ? AND user_id = ? AND status = 'pending'").bind(id, userId).first<Pick<Check, 'created_at' | 'since'>>();
  if (c) await safetyCheckMail(env, userId, await earlierEmails(env, userId, sinceOf(c)), undefined, id);
}

/**
 * The creator's answer. Yes: the wait ends; the caller has checked who answers (factorsPredate, or the emailed link).
 * No: the way into the selling account is locked until an admin unlocks it, what was added to the account since the changes
 * began is taken back, sessions made since then are ended, and the admins are told (the caller also ends the other
 * sessions).
 */
export async function answerSafety(env: Env, userId: string, id: string, yes: boolean, at = now()): Promise<boolean> {
  const c = await env.DB.prepare("UPDATE safety_checks SET status = ?, answered_at = ? WHERE id = ? AND user_id = ? AND status = 'pending' RETURNING created_at, since").bind(yes ? 'yes' : 'no', at, id, userId).first<Pick<Check, 'created_at' | 'since'>>();
  if (!c) return false;
  if (!yes) {
    await env.DB.prepare('UPDATE users SET selling_locked_at = ? WHERE id = ?').bind(at, userId).run();
    // a sign-in from before the changes is the owner's; one made since may be the intruder's
    await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND created_at >= ?').bind(userId, sinceOf(c)).run();
    const left = await takeBackAccess(env, userId, sinceOf(c), at);
    await moneyAlertMail(env, 'a creator reported changes they did not make', [`Creator ${userId} answered "No" to "Was this you?" (${id}).`, 'The way into their selling account is locked and other sessions were ended; their sales go on. Check the account (also its bank account at Stripe) and unlock it in Admin, Money when it is safe.', ...left]).catch(() => 0);
  }
  return true;
}

/**
 * Takes back every way in that was added since the changes began: agent access with its upload and download links, passkeys
 * and two-step verification, and the sign-in email, which returns to the address before them. What could not be taken back
 * is returned for the admins' alert.
 */
async function takeBackAccess(env: Env, userId: string, since: number, at: number): Promise<string[]> {
  const left: string[] = [];
  await env.DB.batch([
    env.DB.prepare('DELETE FROM uploads WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM downloads WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM device_codes WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM sign_in_handoffs WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM login_challenges WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM passkeys WHERE user_id = ? AND created_at >= ?').bind(userId, since),
  ]);
  if (await env.DB.prepare('SELECT 1 FROM users WHERE id = ? AND totp_enabled_at >= ?').bind(userId, since).first()) await disableTwoFactor(env, userId);
  const was = (await earlierEmails(env, userId, since))[0];
  if (was) {
    const r = await env.DB.prepare('UPDATE users SET email = ?1, email_changed_at = ?2 WHERE id = ?3 AND email != ?1 AND NOT EXISTS (SELECT 1 FROM users WHERE email = ?1 AND id != ?3)').bind(was, at, userId).run().catch(() => null);
    const cur = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string }>();
    if (!r || cur?.email !== was) left.push('Their sign-in email was changed and could not be put back: another account uses the earlier address. Restore it by hand.');
  }
  await stopWorkbench(env, userId);
  try { await revokeAllGrants(env, userId); }
  catch (e) { console.error('safety: grants not revoked', userId, (e as Error).message); left.push('Some connected agents could not be disconnected. Try again from the account.'); }
  return left;
}

/** Ends the access of every agent and app connected to the account. */
export async function revokeAllGrants(env: Env, userId: string): Promise<void> {
  // read first, then revoke: a page taken after revoking would skip some
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const r = await env.OAUTH_PROVIDER.listUserGrants(userId, cursor ? { cursor } : undefined);
    ids.push(...r.items.map((g) => g.id));
    cursor = r.cursor;
  } while (cursor);
  for (const id of ids) await env.OAUTH_PROVIDER.revokeGrant(id, userId);
}

/** An admin unlocked the way into the selling account: the creator's "no" is superseded (kept for the record as 'unlocked'). */
export async function unlockSelling(env: Env, userId: string, at = now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET selling_locked_at = NULL WHERE id = ?').bind(userId),
    env.DB.prepare("UPDATE safety_checks SET status = 'unlocked', answered_at = COALESCE(answered_at, ?) WHERE user_id = ? AND status = 'no'").bind(at, userId),
  ]);
}

async function signedCheck(env: Env, id: string, sig: string, sigOf: typeof safetyYesSig): Promise<Check | null> {
  const cleanId = String(id || '').trim();
  const cleanSig = String(sig || '').trim().toLowerCase();
  if (!cleanId || !cleanSig || !env.SESSION_SECRET) return null;
  const row = await env.DB.prepare('SELECT id, user_id, status, created_at, since FROM safety_checks WHERE id = ?').bind(cleanId).first<Check>();
  if (!row) return null;
  return safeEqual(await sigOf(env, row.id, row.user_id), cleanSig) ? row : null;
}
/** The check a "Yes, it was me" link is for, sent only to the address the account had before the changes. Changes nothing. */
export const verifySafetyYes = (env: Env, id: string, sig: string) => signedCheck(env, id, sig, safetyYesSig);
/** The check an emergency-stop link is for. Changes nothing. */
export const verifySafetyEmergency = (env: Env, id: string, sig: string) => signedCheck(env, id, sig, safetyEmergencySig);
/** Whether the emergency link still works: until the check is answered, and for a week after it was sent even if someone said yes. */
export const emergencyOpen = (c: Check, at = now()) => c.status === 'pending' || (c.status === 'yes' && c.created_at > at - EMERGENCY_MS);

/**
 * 1-click emergency stop from safetyCheckMail (no session or 2FA required): verifies the HMAC signature, locks the way
 * into the selling account, takes back what was added to the account since the changes began, ends all sessions, workbench
 * logins and agent access, and alerts admins.
 */
export async function emergencyStopSafety(
  env: Env,
  id: string,
  sig: string,
  at = now(),
): Promise<{ ok: true; userId: string; already: boolean } | { ok: false; reason: 'invalid' | 'answered' }> {
  const row = await verifySafetyEmergency(env, id, sig);
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.status === 'no') return { ok: true, userId: row.user_id, already: true };
  if (!emergencyOpen(row, at)) return { ok: false, reason: 'answered' };
  const r = await env.DB.prepare("UPDATE safety_checks SET status = 'no', answered_at = ? WHERE id = ? AND user_id = ? AND status IN ('pending', 'yes')")
    .bind(at, row.id, row.user_id).run();
  if (!r.meta.changes) {
    const cur = await env.DB.prepare('SELECT status FROM safety_checks WHERE id = ?').bind(row.id).first<{ status: string }>();
    if (cur?.status === 'no') return { ok: true, userId: row.user_id, already: true };
    return { ok: false, reason: 'answered' };
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET selling_locked_at = ? WHERE id = ?').bind(at, row.user_id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.user_id),
  ]);
  const left = await takeBackAccess(env, row.user_id, sinceOf(row), at);
  await moneyAlertMail(env, 'a creator reported changes they did not make', [
    `Creator ${row.user_id} used the 1-click emergency stop on "Was this you?" (${row.id}).`,
    'The way into their selling account is locked and all sessions were ended; their sales go on. Check the account (also its bank account at Stripe) and unlock it in Admin, Money when it is safe.',
    ...left,
  ]).catch(() => 0);
  return { ok: true, userId: row.user_id, already: false };
}

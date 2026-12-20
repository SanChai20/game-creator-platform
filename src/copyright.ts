// Copyright notices and counter-notices under the DMCA (17 U.S.C. §512(c) and (g)), the way /legal/copyright says.
//
//   notice          anyone sends one from /legal/copyright (or by email to the agent; an admin can enter that one too).
//                   Every element §512(c)(3) needs is required, and the sender gets a copy with its reference.
//   disable         an admin finds it valid: the game goes offline at once and cannot go live by any path while the hold
//                   is on (the release gate's "copyright" rule). The creator is emailed the notice and how to answer it.
//                   The notice counts as a strike against the creator.
//   counter-notice  the creator answers from /legal/copyright with every element §512(g)(3) needs. Once an admin accepts
//                   it, the sender of the notice gets a copy, and the game comes back by itself 10 business days later
//                   (restore_after, the schedule's "copyright restores" job) unless the sender says they went to court.
//   repeat infringers  a creator with STRIKE_LIMIT strikes in STRIKE_DAYS is flagged to the admin, who terminates the
//                   account (Users, suspend) in appropriate circumstances.
//
// Every step is written to copyright_log, which is never edited, besides the admin log every admin request goes to.
import { bumpDispositionStmt, endGameSessions } from './disposition';
import { underLimit } from './auth';
import { AppError, bad, notFound, type Env, type Project } from './env';
import { canonicalEmailKey } from './email-auth';
import { getProject, logEvent } from './projects';
import { undeployGame } from './deploy';
import { notifyAdmins, sendMail, type MailPriority } from './mail';
import { OPERATOR } from './contracts/game';
import { now, rid } from './util';
import { addBusinessDays, cleanNotice, counterText, noticeText, slugsIn, str, RESTORE_BUSINESS_DAYS, STRIKE_DAYS, STRIKE_LIMIT, STRIKE_STATUSES, type NoticeInput, type NoticeKind, type NoticeRow } from './copyright-core';
export * from './copyright-core';
import { triageCopyrightNoticeById, validateDmcaChecklist } from './ai-triage';
export { validateDmcaChecklist };
export function triageCopyrightNotice(env: Env, noticeId: string) {
  return triageCopyrightNoticeById(env, noticeId);
}

async function log(env: Env, noticeId: string, projectId: string | null, action: string, detail: string, actor: string) {
  await env.DB.prepare('INSERT INTO copyright_log (notice_id, project_id, action, detail, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(noticeId, projectId, action, detail.slice(0, 2000), actor.slice(0, 80), now()).run();
}

const originOf = (env: Env) => env.PUBLIC_ORIGIN || 'https://hearthcade.com';
const policyUrl = (env: Env) => `${originOf(env)}/legal/copyright`;
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
async function mail(env: Env, noticeId: string, projectId: string | null, to: string, subject: string, paras: string[], what: string, priority: MailPriority = 'txn') {
  const ok = await sendMail(env, { to, subject, text: paras.join('\n\n'), html: paras.map((p) => `<p style="white-space:pre-wrap">${esc(p)}</p>`).join('') }, { priority });
  await log(env, noticeId, projectId, ok ? 'emailed' : 'email_failed', `${what} (${to})`, 'system');
  return ok;
}

const row = (env: Env, id: string) => env.DB.prepare('SELECT * FROM copyright_notices WHERE id = ?').bind(id).first<NoticeRow>();

// ---- receiving -------------------------------------------------------------------------------------------------------

/**
 * A notice of claimed infringement. Each game it names becomes its own record (one reference each, decided on its own),
 * so a notice about several games never leaves one of them unhandled. The sender gets one copy listing every reference;
 * the agent gets a note.
 */
export async function receiveNotice(env: Env, b: NoticeInput, who: { userId?: string | null; net: string; actor?: string }): Promise<{ id: string; ids: string[]; project: string | null; projects: string[] }> {
  const n = cleanNotice('notice', b), t = now();
  const games: Project[] = [];
  for (const slug of slugsIn(n.material)) { const p = await getProject(env, slug); if (p && !games.some((g) => g.id === p.id)) games.push(p); if (games.length >= 20) break; }
  const targets: (Project | null)[] = games.length ? games : [null];
  const ids: string[] = [];
  for (const p of targets) {
    const id = 'cn_' + rid(14);
    ids.push(id);
    await env.DB.prepare(`INSERT INTO copyright_notices (id, kind, project_id, owner_id, user_id, name, organization, address, phone, email, work, material, explanation, signature, statements, status, net, created_at)
      VALUES (?, 'notice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`)
      .bind(id, p?.id ?? null, p?.owner_id ?? null, who.userId ?? null, n.name, n.organization, n.address, n.phone, n.email, n.work, n.material, n.explanation, n.signature, JSON.stringify(n.statements), who.net, t).run();
    await log(env, id, p?.id ?? null, 'received', (p ? `About "${p.title}" (${p.slug}).` : 'No game on the platform matched the addresses given.') + (targets.length > 1 ? ` One of ${targets.length} records for one notice: ${ids.length === 1 ? 'the first' : `with ${ids[0]}`}.` : ''), who.actor || 'sender');
  }
  const refs = targets.map((p, i) => p ? `${ids[i]} (${p.title})` : ids[i]).join(', ');
  const canon = canonicalEmailKey(n.email);
  const coolOk = await underLimit(env, 'copyrightcool:' + canon, 1, 60);
  const perRecipientOk = coolOk && await underLimit(env, 'copyrightto:' + canon, 2, 86400);
  const globalOk = await underLimit(env, 'copyright:all', 200, 86400);
  if (perRecipientOk && globalOk) {
    await mail(env, ids[0], games[0]?.id ?? null, n.email, `Copyright notice received (${ids[0]})`, [
      'Hi,',
      ids.length > 1
        ? `We received your notice of claimed copyright infringement. References: ${ids.join(', ')}. Our copyright agent reviews them and writes to you at this address when each is decided.`
        : `We received your notice of claimed copyright infringement. Reference: ${ids[0]}. Our copyright agent reviews it and writes to you at this address when it is decided.`,
      `Received: ${new Date(t).toISOString()}`,
      `How we handle notices: ${policyUrl(env)}`,
      `— ${OPERATOR.name}, Copyright Agent`,
    ], 'acknowledgement to the sender');
  } else {
    await log(env, ids[0], games[0]?.id ?? null, 'email_skipped', !perRecipientOk ? `Sender acknowledgement skipped by rate limit (${n.email}).` : `Sender acknowledgement skipped by daily global cap (${n.email}).`, 'system');
  }
  if (globalOk) {
    const sent = await notifyAdmins(env, {
      category: 'legal',
      kind: 'copyright_notice',
      subject: `New copyright notice ${ids[0]}${games.length ? `: ${games.map((g) => g.title).join(', ')}` : ''}`,
      lines: [noticeText({ ...n, id: refs, created_at: t }), 'Decide it in the admin console under Reports, Copyright.'],
    });
    await log(env, ids[0], games[0]?.id ?? null, sent > 0 ? 'emailed' : 'email_failed', 'note to the agent (admins + legal)', 'system');
  } else {
    const sent = await notifyAdmins(env, {
      category: 'legal',
      kind: 'copyright_overflow',
      subject: 'Copyright notice email cap reached — check Admin queue',
      lines: [
        `Daily copyright email cap was reached (latest notice: ${ids[0]}). New notices are still stored in the database.`,
        'Review pending notices in the admin console under Reports, Copyright.',
      ],
      dedupeKey: 'copyright:admin_overflow',
      cooldownMs: 3600_000,
    });
    if (sent > 0) {
      await log(env, ids[0], games[0]?.id ?? null, 'emailed', 'coalesced overflow alert to the agent (admins + legal)', 'system');
    } else {
      await log(env, ids[0], games[0]?.id ?? null, 'email_skipped', 'Agent alert coalesced under daily global cap.', 'system');
    }
  }
  for (const nid of ids) { try { await triageCopyrightNoticeById(env, nid).catch(() => null); } catch { /* best-effort */ } }
  return { id: ids[0], ids, project: games[0]?.slug ?? null, projects: games.map((g) => g.slug) };
}

/** A counter-notice from the creator whose game a notice disabled. Only that game's owner can send one. */
export async function receiveCounter(env: Env, b: NoticeInput, who: { userId: string; net: string }): Promise<{ id: string }> {
  const c = cleanNotice('counter', b), t = now();
  const n = await row(env, c.notice_id!);
  if (!n || n.kind !== 'notice') throw notFound('No copyright notice has that reference.');
  const p = n.project_id ? await getProject(env, n.project_id) : null;
  if (!p || p.owner_id !== who.userId) throw new AppError(403, 'Only the creator of the game this notice is about can answer it, signed in to their account.', 'not_owner');
  if (n.status !== 'disabled' && n.status !== 'court') throw bad(n.status === 'countered' ? 'A counter-notice to this notice was already accepted.' : 'This notice did not disable your game, so there is nothing to answer.');
  const open = await env.DB.prepare("SELECT id FROM copyright_notices WHERE kind = 'counter' AND notice_id = ? AND status = 'received'").bind(n.id).first<{ id: string }>();
  if (open) throw bad(`Your counter-notice ${open.id} is waiting for our copyright agent.`);
  const id = 'cc_' + rid(14);
  await env.DB.prepare(`INSERT INTO copyright_notices (id, kind, notice_id, project_id, owner_id, user_id, name, organization, address, phone, email, material, explanation, signature, statements, status, net, created_at)
    VALUES (?, 'counter', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)`)
    .bind(id, n.id, p.id, p.owner_id, who.userId, c.name, c.organization, c.address, c.phone, c.email, c.material, c.explanation, c.signature, JSON.stringify(c.statements), who.net, t).run();
  await log(env, n.id, p.id, 'counter_received', `Counter-notice ${id} from ${c.name}.`, 'creator');
  await log(env, id, p.id, 'received', `Answers notice ${n.id}.`, 'creator');
  await mail(env, id, p.id, c.email, `Counter-notice received (${id})`, [`Hi ${c.name},`, `We received your counter-notice to ${n.id} about "${p.title}". Our copyright agent reviews it and writes to you when it is decided.`, `— ${OPERATOR.name}, Copyright Agent`], 'acknowledgement to the creator');
  const agentSent = await notifyAdmins(env, {
    category: 'legal',
    kind: 'copyright_counter',
    subject: `New counter-notice ${id}: ${p.title}`,
    lines: [counterText({ ...c, id, created_at: t }), 'Decide it in the admin console under Reports, Copyright.'],
  });
  await log(env, id, p.id, agentSent > 0 ? 'emailed' : 'email_failed', 'note to the agent (admins + legal)', 'system');
  try { await triageCopyrightNoticeById(env, id).catch(() => null); } catch { /* best-effort */ }
  return { id };
}

// ---- deciding --------------------------------------------------------------------------------------------------------

/** Takes the game offline and holds it there. Idempotent. */
async function disableGame(env: Env, p: Project, noticeId: string, actor: string) {
  await env.DB.batch([
    env.DB.prepare("UPDATE projects SET copyright_hold = ?, status = CASE WHEN status = 'live' THEN 'offline' ELSE status END, owners_only = 0, updated_at = ? WHERE id = ?").bind(noticeId, now(), p.id),
    bumpDispositionStmt(env, p.id),
  ]);
  // also a game offline that its buyers could still play (src/routes/api.ts takeOffline): access is disabled for everyone
  if (p.status === 'live' || (p.status === 'offline' && p.owners_only)) await undeployGame(env, p.id, 'live');
  await endGameSessions(env, p.id).catch((e) => console.error('copyright hold: ending sessions failed', p.id, String(e)));
  await logEvent(env, p.id, 'copyright_disabled', `Access disabled because of copyright notice ${noticeId}.`, p.live_version, actor);
}

/** Lifts the hold this notice put on the game, unless another notice holds it too. The creator puts it back online. */
async function liftHold(env: Env, n: NoticeRow, actor: string): Promise<boolean> {
  if (!n.project_id) return false;
  const r = await env.DB.prepare(
    `UPDATE projects
     SET copyright_hold = (
       SELECT id FROM copyright_notices
       WHERE kind = 'notice' AND project_id = ?1 AND id != ?2 AND status IN ('disabled', 'countered', 'court')
       ORDER BY created_at LIMIT 1
     ), updated_at = ?3
     WHERE id = ?1 AND copyright_hold = ?2
     RETURNING copyright_hold`
  ).bind(n.project_id, n.id, now()).first<{ copyright_hold: string | null }>();
  if (!r || r.copyright_hold !== null) return false;
  await logEvent(env, n.project_id, 'copyright_restored', `The hold from copyright notice ${n.id} was lifted: the game can be put back online.`, null, actor);
  return true;
}

export type NoticeAction = 'disable' | 'reject' | 'withdraw' | 'court' | 'restore' | 'accept_counter' | 'reject_counter';
export interface Decision { action: NoticeAction; note?: string; project?: string }

/** An admin's decision on a notice or counter-notice. Returns the creator's strikes when a notice disabled a game. */
export async function decide(env: Env, adminId: string, id: string, d: Decision): Promise<{ ok: true; strikes?: number; repeat_infringer?: boolean; restore_after?: number }> {
  const n = await row(env, id);
  if (!n) throw notFound('No such notice.');
  const note = str(d.note, 2000), t = now(), set = (extra = '') => env.DB.prepare(`UPDATE copyright_notices SET status = ?, note = ?, decided_at = ?, decided_by = ?${extra} WHERE id = ?`);
  const isNotice = n.kind === 'notice';
  if (isNotice !== !['accept_counter', 'reject_counter'].includes(d.action)) throw bad(isNotice ? 'That decision is for a counter-notice.' : 'That decision is for a notice.');

  if (d.action === 'disable') {
    if (n.status !== 'received') throw bad(`This notice is already ${n.status}.`);
    // an admin can name the game when the sender's addresses did not
    let p = n.project_id ? await getProject(env, n.project_id) : null;
    if (d.project) { p = await getProject(env, str(d.project, 80)); if (!p) throw notFound('No such game.'); }
    if (!p) throw bad('This notice names no game on the platform. Name the game, or reject the notice.');
    if (p.status === 'removed') throw bad('That game was already removed.');
    await set(', project_id = ?, owner_id = ?').bind('disabled', note, t, adminId, p.id, p.owner_id, n.id).run();
    await disableGame(env, p, n.id, adminId);
    await log(env, n.id, p.id, 'disabled', `Access to "${p.title}" disabled.${note ? ` Note: ${note}` : ''}`, adminId);
    const owner = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(p.owner_id).first<{ email: string; name: string }>();
    const strikes = await strikesOf(env, p.owner_id);
    if (owner?.email) await mail(env, n.id, p.id, owner.email, `Your game "${p.title}" was taken offline after a copyright notice`, [
      `Hi ${owner.name},`, `We received a notice under the US Digital Millennium Copyright Act claiming that "${p.title}" infringes a copyright, and we have disabled access to it. It stays offline while the notice stands; your files and players' purchases are kept.`,
      noticeText(n), ...(note ? [`Our note: ${note}`] : []),
      `If you believe it was removed by mistake or misidentification, you can send a counter-notice: ${policyUrl(env)}?counter=${n.id}. Knowingly misrepresenting that material was removed by mistake can make you liable for damages. If you agree the material infringes, remove it and write to ${OPERATOR.legalEmail}; we can then restore the game.`,
      `This counts as a copyright strike on your account (${strikes} in the last ${STRIKE_DAYS} days). We terminate the accounts of repeat infringers in appropriate circumstances.`,
      `— ${OPERATOR.name}, Copyright Agent`,
    ], 'notice to the creator');
    await mail(env, n.id, p.id, n.email, `Copyright notice ${n.id}: access disabled`, [`Hi ${n.name},`, `We disabled access to "${p.title}" and told its creator. If they send a valid counter-notice we will forward it to you, and restore the game 10 to 14 business days later unless you tell us you have filed a court action.`, `— ${OPERATOR.name}, Copyright Agent`], 'decision to the sender');
    return { ok: true, strikes, repeat_infringer: strikes >= STRIKE_LIMIT };
  }
  if (d.action === 'reject') {
    if (n.status !== 'received') throw bad(`This notice is already ${n.status}.`);
    await set().bind('rejected', note, t, adminId, n.id).run();
    await log(env, n.id, n.project_id, 'rejected', note || 'Not a valid notice.', adminId);
    await mail(env, n.id, n.project_id, n.email, `Copyright notice ${n.id}: no action taken`, [`Hi ${n.name},`, `We reviewed your notice and did not act on it.${note ? ` ${note}` : ''}`, `You can send a corrected notice at ${policyUrl(env)}.`, `— ${OPERATOR.name}, Copyright Agent`], 'decision to the sender');
    return { ok: true };
  }
  if (d.action === 'withdraw' || d.action === 'restore') {
    // withdraw: the sender withdrew it or it was sent in error (no strike). restore: the waiting time after an accepted
    // counter-notice is over, or the creator removed the material and the sender agrees (an admin brings it back early).
    if (!['disabled', 'countered', 'court', 'received'].includes(n.status)) throw bad(`This notice is already ${n.status}.`);
    if (d.action === 'restore' && n.status === 'received') throw bad('This notice has not disabled anything.');
    const status = d.action === 'withdraw' ? 'withdrawn' : 'restored';
    await set(', restore_after = NULL').bind(status, note, t, adminId, n.id).run();
    const lifted = await liftHold(env, n, adminId);
    await log(env, n.id, n.project_id, status, `${lifted ? 'Hold lifted.' : 'No hold to lift.'}${note ? ` Note: ${note}` : ''}`, adminId);
    if (lifted) await tellRestored(env, n);
    return { ok: true };
  }
  if (d.action === 'court') {
    if (n.status !== 'countered' && n.status !== 'disabled') throw bad('Only a notice that disabled a game can be marked as taken to court.');
    await set(', restore_after = NULL').bind('court', note, t, adminId, n.id).run();
    await log(env, n.id, n.project_id, 'court', `The sender says they filed a court action: the game stays disabled.${note ? ` Note: ${note}` : ''}`, adminId);
    return { ok: true };
  }
  // counter-notices
  const parent = n.notice_id ? await row(env, n.notice_id) : null;
  if (n.status !== 'received') throw bad(`This counter-notice is already ${n.status}.`);
  if (d.action === 'reject_counter') {
    await set().bind('rejected', note, t, adminId, n.id).run();
    await log(env, n.id, n.project_id, 'rejected', note || 'Not a valid counter-notice.', adminId);
    if (parent) await log(env, parent.id, parent.project_id, 'counter_rejected', `Counter-notice ${n.id} rejected.`, adminId);
    await mail(env, n.id, n.project_id, n.email, `Counter-notice ${n.id}: not accepted`, [`Hi ${n.name},`, `We reviewed your counter-notice and could not accept it.${note ? ` ${note}` : ''}`, `You can send a corrected one at ${policyUrl(env)}${parent ? `?counter=${parent.id}` : ''}.`, `— ${OPERATOR.name}, Copyright Agent`], 'decision to the creator');
    return { ok: true };
  }
  // accept_counter: forward it to the sender first. Only once that email went out does the counter-notice count as
  // accepted and the restore date start, so a failed send changes nothing and the admin can simply try again.
  if (!parent || (parent.status !== 'disabled' && parent.status !== 'court')) throw bad('The notice it answers no longer disables the game.');
  const court = parent.status === 'court';   // the sender already filed in court: the game stays held, no restore date
  const restoreAfter = court ? null : addBusinessDays(t, RESTORE_BUSINESS_DAYS);
  const when = restoreAfter ? new Date(restoreAfter).toISOString().slice(0, 10) : '';
  const sent = await mail(env, parent.id, parent.project_id, parent.email, `Counter-notice to your copyright notice ${parent.id}`, [
    `Hi ${parent.name},`, court ? 'The creator of the material you reported sent the counter-notice below. You told us you have filed a court action, so the material stays disabled while it is pending.'
      : 'The creator of the material you reported sent the counter-notice below. We will restore the material on or after ' + when + ` (10 business days from today) unless, before then, you tell ${OPERATOR.legalEmail} that you have filed an action seeking a court order to restrain them from engaging in infringing activity relating to the material on our system.`,
    counterText(n), `— ${OPERATOR.name}, Copyright Agent`,
  ], 'counter-notice forwarded to the sender');
  if (!sent) throw new AppError(502, 'The counter-notice could not be emailed to the sender of the notice, so nothing changed. Try again in a few minutes.', 'mail_failed');
  await env.DB.batch([
    set().bind('accepted', note, t, adminId, n.id),
    ...(court ? [] : [env.DB.prepare("UPDATE copyright_notices SET status = 'countered', restore_after = ? WHERE id = ? AND status = 'disabled'").bind(restoreAfter, parent.id)]),
  ]);
  await log(env, n.id, n.project_id, 'accepted', `Forwarded to the sender of ${parent.id}.`, adminId);
  await log(env, parent.id, parent.project_id, 'countered', court ? `Counter-notice ${n.id} accepted and forwarded; the sender already filed in court, so the game stays disabled.` : `Counter-notice ${n.id} accepted: the game comes back on ${when} unless the sender files a court action.`, adminId);
  await mail(env, n.id, n.project_id, n.email, `Counter-notice ${n.id} accepted`, [`Hi ${n.name},`, court ? 'We forwarded your counter-notice to the sender of the notice. They have told us they filed a court action, so your game stays offline while it is pending.'
    : `We forwarded your counter-notice to the sender of the notice. Unless they tell us they have filed a court action, your game can go back online on or after ${when}; we email you when it can.`, `— ${OPERATOR.name}, Copyright Agent`], 'decision to the creator');
  return { ok: true, ...(restoreAfter ? { restore_after: restoreAfter } : {}) };
}

async function tellRestored(env: Env, n: NoticeRow) {
  if (!n.project_id) return;
  const p = await getProject(env, n.project_id);
  const owner = p ? await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(p.owner_id).first<{ email: string; name: string }>() : null;
  if (p && owner?.email) await mail(env, n.id, p.id, owner.email, `"${p.title}" can go back online`, [`Hi ${owner.name},`, `The hold from copyright notice ${n.id} was lifted. You can put "${p.title}" back online from the console.`, `— ${OPERATOR.name}, Copyright Agent`], 'restore to the creator');
}

/** The schedule: notices whose counter-notice waiting time is over lift their hold, unless the sender went to court. */
export async function restoreDue(env: Env, t = now()): Promise<number> {
  const due = await env.DB.prepare("SELECT * FROM copyright_notices WHERE kind = 'notice' AND status = 'countered' AND restore_after IS NOT NULL AND restore_after <= ? LIMIT 20").bind(t).all<NoticeRow>();
  for (const n of due.results) {
    const r = await env.DB.prepare("UPDATE copyright_notices SET status = 'restored', restore_after = NULL, decided_at = ?, decided_by = 'system' WHERE id = ? AND status = 'countered'").bind(t, n.id).run();
    if (!r.meta.changes) continue;
    const lifted = await liftHold(env, n, 'system');
    await log(env, n.id, n.project_id, 'restored', `${RESTORE_BUSINESS_DAYS} business days after the counter-notice with no court action: ${lifted ? 'hold lifted' : 'no hold to lift'}.`, 'system');
    if (lifted) await tellRestored(env, n);
  }
  return due.results.length;
}

/** Strikes: notices that disabled one of the creator's games in the last STRIKE_DAYS and still stand. */
export async function strikesOf(env: Env, ownerId: string, t = now()): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM copyright_notices WHERE kind = 'notice' AND owner_id = ? AND status IN (${STRIKE_STATUSES.map((s) => `'${s}'`).join(', ')}) AND created_at >= ?`)
    .bind(ownerId, t - STRIKE_DAYS * 86400_000).first<{ n: number }>();
  return r?.n || 0;
}

// ---- admin and creator views -----------------------------------------------------------------------------------------

/** The admin queue: open items first (notices and counter-notices waiting for a decision), then the rest, newest first. */
export async function adminList(env: Env, open: boolean, limit: number, offset: number) {
  const where = open ? "(n.status = 'received' OR (n.kind = 'notice' AND n.status IN ('countered')))" : "NOT (n.status = 'received' OR (n.kind = 'notice' AND n.status IN ('countered')))";
  const [rows, tot] = await Promise.all([
    env.DB.prepare(`SELECT n.*, p.title, p.slug, p.status AS game_status, p.copyright_hold, u.name AS owner_name, u.email AS owner_email, u.status AS owner_status
      FROM copyright_notices n LEFT JOIN projects p ON p.id = n.project_id LEFT JOIN users u ON u.id = n.owner_id WHERE ${where} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`).bind(limit, offset).all<NoticeRow & Record<string, any>>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM copyright_notices n WHERE ${where}`).first<{ n: number }>(),
  ]);
  const out = [];
  for (const r of rows.results) {
    const history = await env.DB.prepare('SELECT action, detail, actor, created_at FROM copyright_log WHERE notice_id = ? ORDER BY id').bind(r.id).all();
    let ai_triage_parsed: unknown = null;
    if (typeof r.ai_triage === 'string' && r.ai_triage) { try { ai_triage_parsed = JSON.parse(r.ai_triage); } catch { /* ignore */ } }
    out.push({ ...r, statements: JSON.parse(r.statements || '{}'), strikes: r.owner_id ? await strikesOf(env, r.owner_id) : 0, history: history.results, ...(ai_triage_parsed ? { ai_triage_data: ai_triage_parsed } : {}) });
  }
  return { notices: out, total: tot?.n || 0 };
}

/** What the counter-notice form shows the signed-in creator about a notice: only for the game's owner. */
export async function counterInfo(env: Env, userId: string, id: string) {
  const n = await row(env, id);
  if (!n || n.kind !== 'notice' || n.owner_id !== userId) throw notFound('No copyright notice with that reference is about one of your games.');
  const p = n.project_id ? await getProject(env, n.project_id) : null;
  const counter = await env.DB.prepare("SELECT id, status, created_at FROM copyright_notices WHERE kind = 'counter' AND notice_id = ? ORDER BY created_at DESC LIMIT 1").bind(n.id).first();
  return { id: n.id, status: n.status, received: n.created_at, restore_after: n.restore_after, game: p ? { title: p.title, slug: p.slug } : null,
    from: n.name + (n.organization ? ` (${n.organization})` : ''), work: n.work, material: n.material, counter };
}


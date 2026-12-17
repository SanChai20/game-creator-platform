// Payout and tax changes a team member prepares for a project's owner (owner's decisions, 2026-12-13): the owner is
// always the payee, and a change a member with finance edit (or an admin) prepares takes effect only when the owner
// confirms it with two-step verification. Only the owner withdraws.
//
// Payee details (legal name, country of tax residence, tax form type, currency) are checked by
// the same rules as the owner's own form (checkProfile) and kept until the owner confirms; confirming is the owner's own
// declaration that they are true and their acceptance of the agreement, exactly as on their own form (setProfile).
// A payout account goes straight to the payout partner, as on the owner's own form: the recipient is created in the
// owner's legal name at once and only its id and the masked account are kept (prepareRecipient). Confirming links it
// (applyRecipient): the same 48-hour wait, change mail, risk check and sanctions screening as the owner's own change. A
// rejected, lapsed or void change's new recipient is deactivated at the partner.
//
// A change lapses after 7 days. It is void when its preparer no longer has finance edit on the project, when the
// project is gone, or when the owner's payout details are locked or in final settlement.
import { AppError, type Env } from './env';
import { accessFor } from './collab';
import { can } from './collab-core';
import { applyRecipient, checkProfile, prepareRecipient, profileOf, setProfile, type PreparedRecipient, type ProfileFields, type ProfileSettings } from './payouts';
import { payoutChangeMail } from './mail';
import type { Settings } from './settings';
import { wise, WiseUnknown, type WiseApi } from './wise';
import { now, rid } from './util';

export const CHANGE_DAYS = 7;
type RecipientSettings = Parameters<typeof prepareRecipient>[1];
export type Change = { id: string; owner_id: string; project_id: string; by_user: string; kind: 'profile' | 'account'; payload: string; summary: string; status: string; created_at: number; expires_at: number; decided_at: number | null; decided_by: string | null; note: string | null };

/** The owner's payout details may be changed at all (the owner's own form checks the same). */
async function changeable(env: Env, ownerId: string) {
  if (await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(ownerId).first()) throw new AppError(409, 'Your payout account cannot be changed while your final settlement is paid.', 'settlement_account_locked');
  const p = await profileOf(env, ownerId) as { payout_locked_at?: number | null } | null;
  if (p?.payout_locked_at) throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
}

const fields = (f: ProfileFields) => `${f.legal_name}, ${f.country}, paid in ${f.currency}, tax form ${f.tax_form}`;

async function insert(env: Env, c: Omit<Change, 'id' | 'status' | 'created_at' | 'expires_at' | 'decided_at' | 'decided_by' | 'note'>, api?: WiseApi): Promise<Change> {
  const t = now(), id = 'pc_' + rid();
  await settleApplying(env, c.owner_id, api);
  // one change of a kind waits at a time (unique index, migration 0133): a newer one replaces the older. The older ones'
  // recipients are retired only after the new change is saved, so a recipient the partner hands back again for the same
  // account (P1-25) is seen as still in use.
  const older = (await env.DB.prepare("SELECT * FROM payout_changes WHERE owner_id = ? AND kind = ? AND status = 'pending'").bind(c.owner_id, c.kind).all<Change>()).results;
  const closed: Change[] = [];
  for (const o of older) if (await end(env, o, 'void', null, 'Replaced by a newer change')) closed.push(o);
  try {
    await env.DB.prepare('INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, c.owner_id, c.project_id, c.by_user, c.kind, c.payload, c.summary, 'pending', t, t + CHANGE_DAYS * 86400000).run();
  } catch (e) {
    if (!/UNIQUE/i.test((e as Error).message)) throw e;
    // another change of this kind was saved (or is being applied) at the same moment: this one is not kept
    if (c.kind === 'account') await retire(env, { id, kind: 'account', payload: c.payload }, api, false);
    for (const o of closed) await retire(env, o, api);
    throw new AppError(409, 'Another change to these payout details is being prepared or applied. Try again in a moment.', 'payout_change_busy');
  }
  for (const o of closed) await retire(env, o, api);
  const [by, proj] = await Promise.all([
    env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(c.by_user).first<{ name: string | null }>(),
    env.DB.prepare('SELECT title FROM projects WHERE id = ?').bind(c.project_id).first<{ title: string }>(),
  ]);
  await payoutChangeMail(env, c.owner_id, by?.name || 'A team member', proj?.title || 'your project', c.summary).catch((e) => console.error('payout change mail failed', e));
  return (await env.DB.prepare('SELECT * FROM payout_changes WHERE id = ?').bind(id).first<Change>())!;
}

/** A member's new payee details for the owner, checked as on the owner's own form; nothing changes yet. */
export async function prepareProfileChange(env: Env, s: ProfileSettings, ownerId: string, projectId: string, byUser: string, b: Record<string, unknown>, api?: WiseApi): Promise<Change> {
  if (byUser === ownerId) throw new AppError(400, 'Change your own payout details on your earnings page.', 'own_payout');
  await changeable(env, ownerId);
  const f = checkProfile(b, s);
  return insert(env, { owner_id: ownerId, project_id: projectId, by_user: byUser, kind: 'profile', payload: JSON.stringify(f), summary: `payee details: ${fields(f)}` }, api);
}

/** A member's new payout account for the owner: sent to the payout partner in the owner's legal name now, linked only
 *  when the owner confirms. */
export async function prepareAccountChange(env: Env, s: RecipientSettings, ownerId: string, projectId: string, byUser: string, b: Record<string, unknown>, api?: WiseApi): Promise<Change> {
  if (byUser === ownerId) throw new AppError(400, 'Change your own payout details on your earnings page.', 'own_payout');
  await changeable(env, ownerId);
  const prep = await prepareRecipient(env, s, ownerId, b, api || wise(env));
  const summary = `payout account: ${prep.type.replace(/_/g, ' ')}${prep.last4 ? ` ending ${prep.last4}` : ''} in the name of ${prep.holder}, paid in ${prep.currency}`;
  return insert(env, { owner_id: ownerId, project_id: projectId, by_user: byUser, kind: 'account', payload: JSON.stringify(prep), summary }, api);
}

/** Ends a change that is still in `from` (pending, or applying for the one request that claimed it). Only one ending
 *  wins: the update is conditional on the status, so a confirm and a reject can never both succeed (P1-24). */
async function end(env: Env, c: Pick<Change, 'id'>, status: 'confirmed' | 'rejected' | 'expired' | 'void', by: string | null, note: string | null, from: 'pending' | 'applying' = 'pending') {
  const r = await env.DB.prepare('UPDATE payout_changes SET status = ?, decided_at = ?, decided_by = COALESCE(?, decided_by), note = ? WHERE id = ? AND status = ?').bind(status, now(), by, note, c.id, from).run();
  return !!r.meta.changes;
}

/** Ends a change and, for an account change that was not confirmed, retires the recipient created for it. */
async function close(env: Env, c: Change, status: 'confirmed' | 'rejected' | 'expired' | 'void', by: string | null, note: string | null, api?: WiseApi, from: 'pending' | 'applying' = 'pending') {
  const won = await end(env, c, status, by, note, from);
  if (won && status !== 'confirmed') await retire(env, c, api);
  return won;
}

/** Deactivates the recipient an unconfirmed account change created, unless anything still uses it: a linked or kept
 *  recipient, a withdrawal, or another open change (the partner returns the same recipient id for the same account,
 *  P1-25). A deactivation the partner did not answer is left for retireChangeRecipients to try again (P2-09). */
async function retire(env: Env, c: Pick<Change, 'id' | 'kind' | 'payload'>, api?: WiseApi, mark = true) {
  if (c.kind !== 'account') return;
  const id = (JSON.parse(c.payload) as PreparedRecipient).r?.id;
  const done = () => mark ? env.DB.prepare('UPDATE payout_changes SET recipient_retired_at = ? WHERE id = ?').bind(now(), c.id).run() : null;
  if (!id) { await done(); return; }
  const used = await env.DB.prepare(`SELECT 1 FROM payout_profiles WHERE wise_recipient_id = ?1 UNION ALL SELECT 1 FROM payout_recipients WHERE id = ?1 UNION ALL SELECT 1 FROM payouts WHERE recipient_id = ?1
      UNION ALL SELECT 1 FROM payout_changes WHERE id != ?2 AND status IN ('pending', 'applying') AND json_extract(payload, '$.r.id') = ?1 LIMIT 1`).bind(id, c.id).first();
  if (used) { await done(); return; }
  // the payout partner is reached only here, so a list or a status read never needs it
  try { await (api || wise(env)).deactivateRecipient(id); }
  catch (e) {
    if (e instanceof WiseUnknown) { console.error('recipient deactivation not answered', (e as Error).message); return; }
    console.error('recipient deactivation refused', (e as Error).message);
  }
  await done();
}

/** Recipients of closed, unconfirmed account changes whose deactivation is still owed (the payouts job). */
export async function retireChangeRecipients(env: Env, api?: WiseApi, max = 10): Promise<number> {
  const rows = (await env.DB.prepare("SELECT * FROM payout_changes WHERE kind = 'account' AND recipient_retired_at IS NULL AND status IN ('rejected', 'expired', 'void') ORDER BY decided_at LIMIT ?").bind(max).all<Change>()).results;
  let n = 0;
  for (const c of rows) { await retire(env, c, api); n++; }
  return n;
}

export const APPLY_MS = 5 * 60000;

/** A change whose confirming request stopped half way (claimed, never finished) is settled by what actually happened:
 *  confirmed when the owner's details are the change's, otherwise void (P1-24). */
async function settleApplying(env: Env, ownerId: string, api?: WiseApi) {
  const rows = (await env.DB.prepare("SELECT * FROM payout_changes WHERE owner_id = ? AND status = 'applying' AND decided_at < ?").bind(ownerId, now() - APPLY_MS).all<Change>()).results;
  if (!rows.length) return;
  for (const c of rows) {
    const applied = await appliedNow(env, ownerId, c);
    await close(env, c, applied ? 'confirmed' : 'void', null, applied ? null : 'The confirmation did not finish', api, 'applying');
  }
}

/** Whether the owner's details are now the change's (it was applied, whatever its own row says). */
async function appliedNow(env: Env, ownerId: string, c: Change): Promise<boolean> {
  const p = await profileOf(env, ownerId) as Record<string, unknown> | null, pl = JSON.parse(c.payload);
  return !!p && (c.kind === 'account' ? p.wise_recipient_id === pl.r?.id
    : ['legal_name', 'country', 'tax_form', 'currency'].every((k) => String(p[k] ?? '') === String(pl[k] ?? '')));
}

/** Pending changes that can no longer be confirmed are closed: lapsed, preparer without finance edit, project gone. */
async function tidy(env: Env, rows: Change[], api?: WiseApi): Promise<Change[]> {
  const out: Change[] = [];
  for (const c of rows) {
    if (c.expires_at <= now()) { await close(env, c, 'expired', null, null, api); continue; }
    const p = await env.DB.prepare("SELECT id, owner_id FROM projects WHERE id = ? AND status != 'removed'").bind(c.project_id).first<{ id: string; owner_id: string }>();
    const a = p && p.owner_id === c.owner_id ? await accessFor(env, { id: c.by_user }, p) : null;
    if (!can(a, 'finance') || a?.kind === 'owner') { await close(env, c, 'void', null, 'The person who prepared it no longer has finance edit on the project', api); continue; }
    out.push(c);
  }
  return out;
}

const shown = async (env: Env, rows: Change[]) => {
  const out = [];
  for (const c of rows) {
    const [u, p] = await Promise.all([
      env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(c.by_user).first<{ name: string | null }>(),
      env.DB.prepare('SELECT title FROM projects WHERE id = ?').bind(c.project_id).first<{ title: string }>(),
    ]);
    const pl = JSON.parse(c.payload);
    // what changes, for the page to show in the reader's language: never the recipient's own data beyond the masked account
    const detail = c.kind === 'profile' ? { legal_name: pl.legal_name, country: pl.country, currency: pl.currency, tax_form: pl.tax_form }
      : { type: String(pl.type || '').replace(/_/g, ' '), last4: pl.last4 || null, holder: pl.holder, currency: pl.currency };
    out.push({ id: c.id, kind: c.kind, summary: c.summary, detail, status: c.status, by: u?.name || '', project_id: c.project_id, project: p?.title || '', created_at: c.created_at, expires_at: c.expires_at, decided_at: c.decided_at, note: c.note });
  }
  return out;
};

/** The owner's changes waiting for them. */
export async function ownerChanges(env: Env, ownerId: string, api?: WiseApi) {
  await settleApplying(env, ownerId, api);
  const rows = (await env.DB.prepare("SELECT * FROM payout_changes WHERE owner_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 20").bind(ownerId).all<Change>()).results;
  return shown(env, await tidy(env, rows, api));
}

/** The owner confirms (with their own declarations for payee details) or rejects a change. */
export async function decideChange(env: Env, s: Pick<Settings, 'payout_recipient_currencies' | 'payout_countries' | 'payout_alipay_enabled'> & RecipientSettings, ownerId: string, id: string, accept: boolean, b: Record<string, unknown>, api?: WiseApi) {
  const row = await env.DB.prepare("SELECT * FROM payout_changes WHERE id = ? AND owner_id = ? AND status = 'pending'").bind(id, ownerId).first<Change>();
  if (!row) throw new AppError(404, 'Not found.', 'not_found');
  const [c] = await tidy(env, [row], api);
  const gone = () => new AppError(409, 'This change can no longer be confirmed. Ask for it to be prepared again.', 'payout_change_closed');
  if (!c) throw gone();
  if (!accept) { if (!await close(env, c, 'rejected', ownerId, null, api)) throw gone(); return { status: 'rejected' }; }
  // claimed before anything changes: a reject (or a second confirm) arriving now finds it no longer pending (P1-24)
  const claim = await env.DB.prepare("UPDATE payout_changes SET status = 'applying', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").bind(now(), ownerId, c.id).run();
  if (!claim.meta.changes) throw gone();
  try {
    if (c.kind === 'profile') await setProfile(env, ownerId, { ...(JSON.parse(c.payload) as ProfileFields), confirm: b.confirm, accept: b.accept }, s);
    else await applyRecipient(env, s, ownerId, JSON.parse(c.payload) as PreparedRecipient, api || wise(env));
  } catch (e) {
    // The change's write may have gone through with its answer lost (retest 2026-12-14: the change went back to pending,
    // the owner rejected it and saw "rejected", and 48 hours later the money went to the new account). What actually
    // happened decides: applied is confirmed.
    const clientErr = e instanceof AppError && e.status >= 400 && e.status < 500;
    if (!clientErr && await appliedNow(env, ownerId, c).catch(() => false)) { await end(env, c, 'confirmed', ownerId, null, 'applying'); return { status: 'confirmed' }; }
    const code = (e as AppError).code;
    // a change that can never apply now is closed; one the owner can fix (their declarations) waits again
    if (
      code === 'payout_change_stale' || code === 'settlement_account_locked' || code === 'payout_details_locked'
      || code === 'payout_country' || code === 'payout_currency_closed'
      || code === 'personal_account_only' || code === 'payout_route_unsupported'
      || code === 'tax_form' || code === 'payout_profile_required'
    ) await close(env, c, 'void', null, (e as Error).message, api, 'applying');
    else await env.DB.prepare("UPDATE payout_changes SET status = 'pending', decided_at = NULL, decided_by = NULL WHERE id = ? AND status = 'applying'").bind(c.id).run();
    throw e;
  }
  await end(env, c, 'confirmed', ownerId, null, 'applying');
  return { status: 'confirmed' };
}

/** What a project's finance member sees of the owner's payout setup: status only at read; at edit also the payee name,
 *  country, currency and the masked account, and the changes prepared through this project. Never balances. */
export async function memberPayoutView(env: Env, ownerId: string, projectId: string, edit: boolean, api?: WiseApi) {
  const p = await profileOf(env, ownerId);
  const status = {
    payee: !p ? 'missing' : p.eligibility === 'approved' && p.identity_status === 'approved' ? 'ready' : p.eligibility === 'rejected' ? 'rejected' : 'checking',
    tax: !p ? 'missing' : p.tax_status === 'approved' ? 'ready' : p.tax_status === 'rejected' ? 'rejected' : 'checking',
    account: !p?.wise_recipient_id ? 'missing' : p.verification_status === 'passed' || p.verification_status === 'fallback_passed' ? 'ready' : 'checking',
  };
  if (!edit) return { status };
  await settleApplying(env, ownerId, api);
  await tidy(env, (await env.DB.prepare("SELECT * FROM payout_changes WHERE owner_id = ? AND status = 'pending'").bind(ownerId).all<Change>()).results, api);
  const changes = (await env.DB.prepare('SELECT * FROM payout_changes WHERE owner_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 10').bind(ownerId, projectId).all<Change>()).results;
  return {
    status,
    profile: p ? { legal_name: p.legal_name, country: p.country, currency: p.currency, tax_form: p.tax_form, account: p.recipient_summary, holder: p.recipient_holder } : null,
    changes: await shown(env, changes),
  };
}

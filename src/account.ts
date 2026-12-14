// Account basics (security review, finding 8): deleting an account.
// Deleting keeps what the platform must keep as a record (purchases and payments) under the account's id, and removes
// or blanks everything that is about the person: email, name, passkeys, sign-ins, saves, stats, scores and reviews. The
// id stays, so purchase records still add up. A creator's sales money was never held here: it is in their own Stripe
// account, which stays theirs.
import type { Env } from './env';
import { now } from './util';
import { acpControl, revokeAccountAccess } from './acp-control';
// @ts-ignore plain JS module
import { deleteAccountStmts as socialDeleteStmts } from './social-rules.js';
// @ts-ignore plain JS module
import { deleteAccountStmts as followDeleteStmts } from './follows.js';
import { deleteStatements as collectionDeleteStmts } from './collections.js';
import { deleteStatements as communityDeleteStmts } from './community.js';
import { deleteStatements as clipDeleteStmts, keysOf as clipKeys } from './clips.js';
import { deleteStatements as partyDeleteStmts } from './parties.js';
import { deleteStatements as levelDeleteStmts } from './levels.js';

/** Why this account cannot be deleted yet, or null when it can. Each reason is something the person can do first. */
export async function deleteBlocker(env: Env, u: { id: string; role: string }): Promise<string | null> {
  if (u.role === 'admin') return 'An admin account cannot be deleted. Ask another admin to remove your admin role first.';
  const games = await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND status != 'removed'").bind(u.id).first<{ n: number }>();
  // a creator's games have buyers and players to look after, so deleting a creator account goes through the platform
  if (games?.n) return `You have ${games.n === 1 ? 'a game' : `${games.n} games`} on the platform. To delete a creator account, write to us, so the players of your games can be looked after.`;
  // earnings the platform still owes (or a withdrawal on its way) are settled first: a final settlement, even below the
  // minimum, once the checks are complete (payments v7.3 §5, /legal/creators §10)
  const owed = await env.DB.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = ? AND currency = 'gbp'").bind(u.id).first<{ n: number }>().catch(() => null);
  const moving = await env.DB.prepare("SELECT 1 FROM payouts WHERE user_id = ? AND status NOT IN ('delivered', 'canceled', 'returned', 'failed') LIMIT 1").bind(u.id).first().catch(() => null);
  if ((owed?.n || 0) !== 0 || moving) return 'You have earnings with us, or a withdrawal on its way. Write to us to close your account: we pay a final settlement once the checks are complete.';
  return null;
}

/** Deletes the account's personal data and ends every sign-in. Call deleteBlocker first. */
export async function deleteAccount(env: Env, userId: string): Promise<void> {
  const db = env.DB, t = now();
  // its conversations with the creator assistant (assistant/src/store.ts keeps them under this prefix)
  try {
    let cur: string | undefined;
    do {
      const l = await env.FILES.list({ prefix: `assistant/sessions/${userId}/`, cursor: cur });
      if (l.objects.length) await env.FILES.delete(l.objects.map((o) => o.key));
      cur = l.truncated ? l.cursor : undefined;
    } while (cur);
  } catch { /* the rows go below; the daily cleanup has no assistant files to miss */ }
  // the account's clips: their videos first, then their rows below
  const clipFiles = await clipKeys(db, userId).catch(() => [] as string[]);
  for (let i = 0; i < clipFiles.length; i += 100) await env.FILES.delete(clipFiles.slice(i, i + 100)).catch(() => {});
  // Stop workbench runs and revoke all OAuth grants BEFORE deleting bridge/grant tracking rows (preserves retry indices if KV fails)
  let grantsOk = await revokeAccountAccess(env, userId).catch(() => false);
  try {
    let cursor: string | undefined;
    do {
      const r = await env.OAUTH_PROVIDER.listUserGrants(userId, cursor ? { cursor } : undefined);
      for (const g of r.items) await env.OAUTH_PROVIDER.revokeGrant(g.id, userId);
      cursor = r.cursor;
    } while (cursor);
  } catch (e) {
    grantsOk = false;
    console.error('grants not revoked for deleted account', userId, (e as Error).message);
  }
  await db.batch([
    // Reviews leave their games' ratings, unless they were already hidden (a hidden review is not counted).
    db.prepare(`UPDATE projects SET rating_sum = rating_sum - (SELECT r.rating FROM reviews r WHERE r.project_id = projects.id AND r.user_id = ?1),
      rating_count = rating_count - 1 WHERE id IN (SELECT project_id FROM reviews WHERE user_id = ?1 AND hidden = 0)`).bind(userId),
    db.prepare('DELETE FROM reviews WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM review_translations WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM saves WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM player_stats WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM player_games WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM library_games WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM scores WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM achievement_unlocks WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM event_players WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM wishlists WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM playtest_testers WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM jam_votes WHERE voter_id = ?').bind(userId),
    db.prepare('DELETE FROM coupon_uses WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM bundle_games WHERE bundle_id IN (SELECT id FROM bundles WHERE owner_id = ?)').bind(userId),
    db.prepare('DELETE FROM bundles WHERE owner_id = ?').bind(userId),
    db.prepare('DELETE FROM challenge_scores WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM challenge_streaks WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM player_profiles WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM rec_dismissed WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM queue_seen WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM trials WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM match_ratings WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM match_seats WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM device_codes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM acp_pairs WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM acp_links WHERE user_id = ?').bind(userId),
    ...(grantsOk
      ? [db.prepare('DELETE FROM acp_bridges WHERE user_id = ?').bind(userId), db.prepare('DELETE FROM acp_grant_issues WHERE user_id = ?').bind(userId)]
      : [db.prepare('DELETE FROM acp_bridges WHERE user_id = ? AND (grant_id IS NULL OR grant_revoked_at IS NOT NULL)').bind(userId), db.prepare("DELETE FROM acp_grant_issues WHERE user_id = ? AND state IN ('revoked', 'none')").bind(userId)]),
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM passkeys WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM passkey_challenges WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM email_codes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM login_challenges WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM sign_in_handoffs WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM assistant_sessions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM assistant_usage WHERE user_id IN (?, ?)').bind(userId, 'p:' + userId),
    // support requests and their messages (src/support.ts)
    db.prepare('DELETE FROM support_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE user_id = ?)').bind(userId),
    db.prepare('DELETE FROM support_tickets WHERE user_id = ?').bind(userId),
    // friends lose the account; its chats, requests, invites and blocks go with it (reports about it stay for admins)
    ...(socialDeleteStmts(db, userId) as D1PreparedStatement[]),
    ...(followDeleteStmts(db, userId) as D1PreparedStatement[]),
    ...(collectionDeleteStmts(db, userId) as D1PreparedStatement[]),
    ...(communityDeleteStmts(db, userId) as D1PreparedStatement[]),
    ...(clipDeleteStmts(db, userId) as D1PreparedStatement[]),
    ...(partyDeleteStmts(db, userId) as D1PreparedStatement[]),
    ...(levelDeleteStmts(db, userId) as D1PreparedStatement[]),
    // what else is about the person (audit M8): the browser of each play, push addresses and their settings, the words of
    // its refund requests, game reports and storage requests, team places and invites, upload and download links. The
    // rows that count something (a play, a report) stay, without the person in them.
    db.prepare('UPDATE plays SET ua = NULL WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM push_prefs WHERE user_id = ?').bind(userId),
    db.prepare('UPDATE refund_requests SET note = NULL WHERE user_id = ?').bind(userId),
    db.prepare('UPDATE game_reports SET detail = NULL WHERE user_id = ?').bind(userId),
    db.prepare('UPDATE storage_requests SET reason = NULL, note = NULL WHERE user_id = ?').bind(userId),
    db.prepare("UPDATE board_posts SET title = CASE WHEN title IS NULL THEN NULL ELSE '' END WHERE user_id = ?").bind(userId),
    db.prepare('DELETE FROM project_members WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM project_invites WHERE user_id = ?1 OR invited_by = ?1 OR email = (SELECT email FROM users WHERE id = ?1)').bind(userId),
    db.prepare('DELETE FROM uploads WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM downloads WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM coupon_holds WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM friend_shares WHERE user_id = ?').bind(userId),
    // gift requests to and from it (gifts already given stay: they are purchases)
    db.prepare('DELETE FROM gift_requests WHERE from_id = ?1 OR to_id = ?1').bind(userId),
    // the address is freed for a new account; the row stays so purchases keep their owner
    db.prepare(`UPDATE users SET email = ?1, name = 'Deleted account', pw_hash = '!', email_verified_at = NULL, status = 'deleted', role = 'user', stripe_customer = NULL, totp_secret = NULL, totp_enabled_at = NULL, totp_pending = NULL, last_seen_at = ?2 WHERE id = ?3`)
      .bind(`deleted-${userId}@deleted.invalid`, t, userId),
  ]);
  // its workbench (src/acp.ts AcpHub) closes its pages and agents and forgets its teams
  try { await acpControl(env, userId)?.purge(); }
  catch (e) { console.error('workbench not purged for deleted account', userId, (e as Error).message); }
}


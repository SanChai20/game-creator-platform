// Account basics (security review, finding 8): deleting an account.
// Deleting keeps what the platform must keep as a record (purchases and payments) under the account's id, and removes
// or blanks everything that is about the person: email, name, passkeys, sign-ins, saves, stats, scores and reviews. The
// id stays, so purchase records still add up. A creator's sales money was never held here: it is in their own Stripe
// account, which stays theirs.
import type { Env } from './env';
import { hmacHex, now } from './util';
import { canonicalEmailKey } from './email-auth';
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

const DAY_MS = 86400000;

export interface AbuseMatch {
  matched: boolean;
  ban_flag: number;
  refunds_30d: number;
  deleted_at: number | null;
}

/** Salted HMAC-SHA256 hash of an email or card fingerprint for cross-deletion abuse checks (never stores plaintext). */
export async function abuseHash(env: Pick<Env, 'SESSION_SECRET'>, kind: 'email' | 'card', value: string): Promise<string> {
  const secret = String(env?.SESSION_SECRET || '') || 'hearthcade-abuse-salt';
  const norm = kind === 'email' ? canonicalEmailKey(value) : String(value || '').trim();
  return hmacHex(secret, `deleted-abuse:${kind}:${norm}`);
}

/** Looks up whether an email matches a deleted account's abuse hash record. */
export async function isDeletedAbuseEmail(env: Pick<Env, 'DB' | 'SESSION_SECRET'>, email: string | null | undefined): Promise<AbuseMatch | null> {
  if (!email) return null;
  const h = await abuseHash(env, 'email', email);
  try {
    const row = await env.DB.prepare('SELECT deleted_at, refunds_30d, ban_flag FROM deleted_abuse_hashes WHERE kind = ? AND hash = ?')
      .bind('email', h).first<{ deleted_at: number; refunds_30d: number; ban_flag: number }>();
    return row ? { matched: true, ban_flag: row.ban_flag || 0, refunds_30d: row.refunds_30d || 0, deleted_at: row.deleted_at } : null;
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message))) return null;
    throw e;
  }
}

/** Looks up whether an email, card fingerprint(s), or user's email/cards match deleted_abuse_hashes. */
export async function deletedAbuseMatch(
  env: Pick<Env, 'DB' | 'SESSION_SECRET'>,
  opts: { email?: string | null; cards?: (string | null | undefined)[]; userId?: string | null },
): Promise<AbuseMatch | null> {
  const checks: ['email' | 'card', string][] = [];
  let email = opts.email || null;
  const cards = new Set((opts.cards || []).filter((c): c is string => !!c));
  if (opts.userId && (!email || !cards.size)) {
    if (!email) {
      const u = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(opts.userId).first<{ email: string | null }>();
      email = u?.email || null;
    }
    const cRows = (await env.DB.prepare('SELECT card_fp FROM account_cards WHERE user_id = ?').bind(opts.userId).all<{ card_fp: string }>()).results;
    for (const r of cRows) if (r.card_fp) cards.add(r.card_fp);
  }
  if (email && !email.endsWith('@deleted.invalid')) checks.push(['email', await abuseHash(env, 'email', email)]);
  for (const c of cards) checks.push(['card', await abuseHash(env, 'card', c)]);
  if (!checks.length) return null;
  try {
    let best: AbuseMatch | null = null;
    for (const [kind, hash] of checks) {
      const row = await env.DB.prepare('SELECT deleted_at, refunds_30d, ban_flag FROM deleted_abuse_hashes WHERE kind = ? AND hash = ?')
        .bind(kind, hash).first<{ deleted_at: number; refunds_30d: number; ban_flag: number }>();
      if (row) {
        const cur: AbuseMatch = best ?? { matched: true, ban_flag: 0, refunds_30d: 0, deleted_at: null };
        best = {
          matched: true,
          ban_flag: Math.max(cur.ban_flag, row.ban_flag || 0),
          refunds_30d: Math.max(cur.refunds_30d, row.refunds_30d || 0),
          deleted_at: Math.max(cur.deleted_at ?? 0, row.deleted_at),
        };
      }
    }
    return best;
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message))) return null;
    throw e;
  }
}

/** Why this account cannot be deleted yet, or null when it can. Each reason is something the person can do first. */
export async function deleteBlocker(env: Env, u: { id: string; role: string }): Promise<string | null> {
  if (u.role === 'admin') return 'An admin account cannot be deleted. Ask another admin to remove your admin role first.';
  const games = await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND status != 'removed'").bind(u.id).first<{ n: number }>();
  // a creator's games have buyers and players to look after, so deleting a creator account goes through the platform
  if (games?.n) return `You have ${games.n === 1 ? 'a game' : `${games.n} games`} on the platform. To delete a creator account, write to us, so the players of your games can be looked after.`;
  // Fail closed on DB errors: never swallow failures when checking money, disputes, refunds, or settlements.
  const t = now();
  const [owed, moving, settlement, recentPayout, dispute, refReq] = await Promise.all([
    env.DB.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = ? AND currency = 'gbp'").bind(u.id).first<{ n: number }>(),
    env.DB.prepare("SELECT 1 FROM payouts WHERE user_id = ? AND status NOT IN ('delivered', 'canceled', 'returned', 'failed') LIMIT 1").bind(u.id).first(),
    env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open' LIMIT 1").bind(u.id).first(),
    env.DB.prepare("SELECT 1 FROM payouts WHERE user_id = ? AND status IN ('sent', 'delivered') AND COALESCE(delivered_at, sent_at, funded_at, requested_at) > ? LIMIT 1").bind(u.id, t - 30 * DAY_MS).first(),
    env.DB.prepare(
      `SELECT 1 FROM purchases WHERE (user_id = ?1 OR owner_id = ?1) AND dispute_open_at IS NOT NULL
       UNION ALL SELECT 1 FROM skill_purchases WHERE (user_id = ?1 OR owner_id = ?1) AND dispute_open_at IS NOT NULL LIMIT 1`
    ).bind(u.id).first(),
    env.DB.prepare(
      `SELECT 1 FROM refund_requests WHERE (user_id = ?1 OR owner_id = ?1) AND status IN ('pending', 'refunding')
       UNION ALL SELECT 1 FROM purchases WHERE (user_id = ?1 OR owner_id = ?1) AND status = 'refunding'
       UNION ALL SELECT 1 FROM skill_purchases WHERE (user_id = ?1 OR owner_id = ?1) AND status = 'refunding' LIMIT 1`
    ).bind(u.id).first(),
  ]);
  // earnings the platform still owes (or a withdrawal on its way, or an open final settlement) are settled first
  if ((owed?.n || 0) !== 0 || moving || settlement) return 'You have earnings with us, or a withdrawal on its way. Write to us to close your account: we pay a final settlement once the checks are complete.';
  if (recentPayout) return 'A payout was sent within the last 30 days. Wait until 30 days have passed before deleting your account.';
  if (dispute) return 'You have an open payment dispute. Wait until it is resolved before deleting your account.';
  if (refReq) return 'You have an open refund request. Wait until it is resolved before deleting your account.';
  return null;
}

/** Deletes the account's personal data and ends every sign-in. Call deleteBlocker first. */
export async function deleteAccount(env: Env, userId: string): Promise<void> {
  const db = env.DB, t = now();
  // Capture email, card fingerprints, 30d refund count, and ban flag BEFORE anonymizing user rows.
  const [userRow, refRow, banRow, cardRows] = await Promise.all([
    db.prepare('SELECT email, status, refund_review_at FROM users WHERE id = ?').bind(userId).first<{ email: string | null; status: string; refund_review_at: number | null }>(),
    db.prepare("SELECT COUNT(*) AS n FROM purchases p WHERE p.user_id = ? AND p.status = 'refunded' AND p.gifted_by IS NULL AND p.duplicate = 0 AND p.refunded_at > ? AND (p.risk_hold IS NULL OR p.risk_hold NOT LIKE 'takedown:%') AND EXISTS (SELECT 1 FROM refund_requests q WHERE q.purchase_id = p.id AND COALESCE(q.origin, 'buyer') = 'buyer')").bind(userId, t - 30 * DAY_MS).first<{ n: number }>(),
    db.prepare('SELECT 1 FROM risk_bans WHERE creator_id = ? LIMIT 1').bind(userId).first(),
    db.prepare(
      `SELECT DISTINCT card_fp FROM account_cards WHERE user_id = ?1
       UNION SELECT DISTINCT card_fp FROM purchases WHERE user_id = ?1 AND card_fp IS NOT NULL
       UNION SELECT DISTINCT card_fp FROM skill_purchases WHERE user_id = ?1 AND card_fp IS NOT NULL`
    ).bind(userId).all<{ card_fp: string }>(),
  ]);
  const refunds30d = refRow?.n || 0;
  const banFlag = (userRow?.status === 'suspended' || !!userRow?.refund_review_at || !!banRow) ? 1 : 0;
  const abuseEntries: ['email' | 'card', string][] = [];
  if (userRow?.email && !userRow.email.endsWith('@deleted.invalid')) {
    abuseEntries.push(['email', await abuseHash(env, 'email', userRow.email)]);
  }
  for (const r of cardRows.results) {
    if (r.card_fp) abuseEntries.push(['card', await abuseHash(env, 'card', r.card_fp)]);
  }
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
    db.prepare('DELETE FROM account_security WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM safety_checks WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM trial_launches WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM blocks WHERE user_id = ?1 OR blocked_id = ?1').bind(userId),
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
    db.prepare("UPDATE game_reports SET detail = '', status = CASE WHEN status = 'open' THEN 'withdrawn' ELSE status END, resolved_at = CASE WHEN status = 'open' THEN ?1 ELSE resolved_at END, resolved_by = CASE WHEN status = 'open' THEN 'deleted_account' ELSE resolved_by END WHERE user_id = ?2").bind(t, userId),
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
  // Store salted HMAC hashes for cross-deletion abuse prevention (preserving 30d refund count & ban flag).
  if (abuseEntries.length) {
    try {
      await db.batch(
        abuseEntries.map(([kind, hash]) =>
          db.prepare(
            `INSERT INTO deleted_abuse_hashes (kind, hash, deleted_at, refunds_30d, ban_flag) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(kind, hash) DO UPDATE SET
               deleted_at = MAX(deleted_at, excluded.deleted_at),
               refunds_30d = MAX(refunds_30d, excluded.refunds_30d),
               ban_flag = MAX(ban_flag, excluded.ban_flag)`
          ).bind(kind, hash, t, refunds30d, banFlag)
        )
      );
    } catch (e) {
      if (!/no such table/i.test(String((e as Error)?.message))) throw e;
    }
  }
  // its workbench (src/acp.ts AcpHub) closes its pages and agents and forgets its teams, and its PlayClock purges buffered state
  try { await acpControl(env, userId)?.purge(); }
  catch (e) { console.error('workbench not purged for deleted account', userId, (e as Error).message); }
  if (env.PLAY_CLOCK) {
    try { await (env.PLAY_CLOCK.get(env.PLAY_CLOCK.idFromName(userId)) as unknown as { purge(): Promise<void> }).purge(); }
    catch (e) { console.error('play clock not purged for deleted account', userId, (e as Error).message); }
  }
}


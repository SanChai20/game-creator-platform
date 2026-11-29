// Whose opinion counts (audit D8): an account counts for ratings, reviews and jam votes once its email is confirmed and it
// is a few days old, or once it has bought something. Accounts cost only an email address, so a batch made today to
// boost a game, or to push it off the New shelf, has no say until then. Plain JS over a D1-shaped database.
export const VOTER_MIN_AGE_MS = 3 * 24 * 3600 * 1000;
export const VOTER_WAIT = 'New accounts can rate and vote after 3 days, or after their first purchase. You can still play.';

/** True when this account's ratings and votes count now. */
export async function trustedVoter(db, uid, t = Date.now()) {
  if (!uid) return false;
  const r = await db.prepare(`SELECT u.role, u.created_at, u.email_verified_at,
      EXISTS (SELECT 1 FROM purchases p WHERE p.user_id = u.id AND p.status = 'paid' AND p.price_cents > 0) AS bought
    FROM users u WHERE u.id = ? AND u.status = 'active'`).bind(uid).first();
  if (!r) return false;
  return r.role === 'admin' || !!r.bought || (!!r.email_verified_at && t - r.created_at >= VOTER_MIN_AGE_MS);
}

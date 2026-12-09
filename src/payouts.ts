// Creator payouts: moving available earnings from the platform's Stripe balance to creators' connected accounts.
import { AppError, type Env } from './env';
import { getSettings } from './settings';
import { stripe, stripeCode, stripeReady } from './stripe';
import { now, rid } from './util';
import { payoutSentMail } from './mail';
import { availableRow } from './earnings';
import { transferRoom, usd, type Bal } from './platform-payouts';

/**
 * Takes `amount` off a creator's available balance and, for Stripe, sends the Transfer. Used by the Withdraw button and
 * by the daily automatic payout. Refuses (409) when another withdrawal is pending or the balance no longer covers it.
 */
export async function startWithdrawal(env: Env, userId: string, amount: number, method: 'stripe' | 'manual', details = ''): Promise<{ id: string; result: 'paid' | 'failed' | 'unknown' | 'requested' }> {
  // Only a whole, positive number of cents leaves the balance: a zero (an admin minimum of 0 on an empty balance) or a
  // negative amount would write a credit or an empty transfer instead of a withdrawal.
  if (!Number.isInteger(amount) || amount <= 0) throw new AppError(400, 'There is nothing to withdraw yet.', 'bad_request');
  if (await env.DB.prepare("SELECT 1 FROM withdrawals WHERE user_id = ? AND status = 'pending'").bind(userId).first()) throw new AppError(409, 'You already have a withdrawal in progress.', 'pending');
  // A Stripe transfer waits while it would leave the platform's available balance under the floor: Stripe bills some
  // fees against the available balance while sales are still pending, and an empty balance would go negative.
  if (method === 'stripe' && !(await platformCanTransfer(env, amount)))
    throw new AppError(409, 'Payouts are catching up with the payment processor. Your earnings are safe and go out with the next daily payout.', 'balance_waiting');
  const id = 'wd_' + rid(16), t = now();
  // One statement debits the ledger only if the available balance still covers it, so two requests cannot both succeed.
  // The debit and the withdrawal record are one transaction, so a failure between them cannot take money off the balance
  // without a withdrawal to show for it (or the reverse).
  const [debit] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at)
       SELECT ?1, 'withdrawal', -?2, ?3, 'Withdrawal', ?4, ?4
       WHERE (SELECT COALESCE(SUM(CASE WHEN ${availableRow('lb', '?4')} THEN lb.amount_cents ELSE 0 END), 0) FROM ledger lb WHERE lb.user_id = ?1) >= ?2`).bind(userId, amount, id, t),
    env.DB.prepare("INSERT INTO withdrawals (id, user_id, amount_cents, method, details, status, created_at) SELECT ?1, ?2, ?3, ?4, ?5, 'pending', ?6 WHERE EXISTS (SELECT 1 FROM ledger WHERE ref = ?1 AND kind = 'withdrawal')")
      .bind(id, userId, amount, method, details.slice(0, 500), t),
  ]);
  if (!debit.meta.changes) throw new AppError(409, 'Your balance changed. Try again.', 'conflict');
  if (method !== 'stripe') return { id, result: 'requested' };
  const acct = await env.DB.prepare('SELECT stripe_account FROM users WHERE id = ?').bind(userId).first<{ stripe_account: string | null }>();
  return { id, result: await sendTransfer(env, { id, user_id: userId, amount_cents: amount, stripe_account: acct!.stripe_account! }) };
}

/** Whether the platform's Stripe balance can send `amount` now and keep the floor (settings stripe_balance_floor_cents). */
export async function platformCanTransfer(env: Env, amount: number): Promise<boolean> {
  const s = await getSettings(env);
  const bal = await stripe<Bal>(env, 'GET', '/balance');
  return transferRoom(usd(bal.available), usd(bal.pending), s.stripe_balance_floor_cents) >= amount;
}

/**
 * Daily automatic payout: every creator whose payout account is ready and whose available balance reached the minimum
 * gets it transferred, so the platform holds creator money only for the hold period. Stripe then pays it out to their bank
 * on the connected account's payout schedule. Creators can still withdraw earlier with the Withdraw button.
 */
export async function autoPayouts(env: Env, max = 200): Promise<void> {
  const s = await getSettings(env);
  if (!s.auto_payouts || !stripeReady(env)) return;
  const t = now();
  const rows = await env.DB.prepare(
    `SELECT u.id, SUM(CASE WHEN ${availableRow('l', '?1')} THEN l.amount_cents ELSE 0 END) AS available
     FROM users u JOIN ledger l ON l.user_id = u.id
     WHERE u.stripe_account IS NOT NULL AND u.stripe_payouts_enabled = 1 AND u.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM withdrawals w WHERE w.user_id = u.id AND w.status = 'pending')
     GROUP BY u.id HAVING available >= ?2 LIMIT ?3`).bind(t, Math.max(1, s.withdraw_min_cents), max).all<{ id: string; available: number }>();
  for (const r of rows.results) {
    try { await startWithdrawal(env, r.id, r.available, 'stripe'); }
    catch (e) { console.error('auto payout failed', r.id, (e as Error).message); }
  }
}

/**
 * Sends (or re-sends, with the same idempotency key, so Stripe never pays twice) a withdrawal's transfer. Only a clear
 * refusal returns the money to the balance; when the outcome is unknown the withdrawal stays pending for the next try.
 */
export async function sendTransfer(env: Env, w: { id: string; user_id: string; amount_cents: number; stripe_account: string }): Promise<'paid' | 'failed' | 'unknown'> {
  try {
    const tr = await stripe<{ id: string }>(env, 'POST', '/transfers', { amount: w.amount_cents, currency: 'usd', destination: w.stripe_account, metadata: { withdrawal: w.id, user_id: w.user_id } }, w.id);
    const r = await env.DB.prepare("UPDATE withdrawals SET status = 'paid', provider_ref = ?, settled_at = ?, error = NULL WHERE id = ? AND status = 'pending'").bind(tr.id, now(), w.id).run();
    // Only the call that marked it paid sends the email, so a retry never mails the creator twice.
    if (r.meta.changes) await payoutSentMail(env, w.user_id, w.amount_cents);
    return 'paid';
  } catch (e) {
    if (e instanceof AppError && e.code === 'stripe_error' && stripeCode(e) === 'balance_insufficient') {
      // The platform's Stripe balance could not cover it (src/platform-payouts.ts keeps creator money in Stripe, so this
      // should not happen). Nothing is wrong with the creator's account: the money goes back to their balance and the
      // next daily payout tries again under a new withdrawal.
      await reverseWithdrawal(env, w.id, w.user_id, w.amount_cents, 'failed', 'The platform balance could not cover this transfer yet. It is sent again with the next daily payout.');
      console.error('creator transfer refused: platform balance insufficient', w.id, w.amount_cents);
      return 'failed';
    }
    if (e instanceof AppError && e.code === 'stripe_error') {
      await reverseWithdrawal(env, w.id, w.user_id, w.amount_cents, 'failed', e.message);
      // A clear refusal (a restricted or closed account) would fail again in every daily payout (audit M6): automatic
      // payouts stop until the creator checks their payout account again (/billing/payout-account/refresh).
      await env.DB.prepare('UPDATE users SET stripe_payouts_enabled = 0 WHERE id = ?').bind(w.user_id).run();
      return 'failed';
    }
    await env.DB.prepare("UPDATE withdrawals SET error = ?, tried_at = ? WHERE id = ? AND status = 'pending'").bind(('Unconfirmed: ' + String((e as Error).message)).slice(0, 300), now(), w.id).run();
    return 'unknown';
  }
}

/** Stripe keeps an idempotency key for 24 hours: a transfer is re-sent under its key only well inside that (audit M6). */
export const RETRY_KEY_MS = 22 * 3600_000;

/**
 * Stripe withdrawals whose transfer was never confirmed (cron, every 10 minutes), the longest untried first so a few stuck
 * ones never starve the rest. Within RETRY_KEY_MS the transfer is sent again under its own key, which Stripe answers
 * with the first one if it went through. Past that a retry could pay twice, so Stripe's transfers to the account are
 * searched for this withdrawal instead: found, it is marked paid; not found, it stays pending for an admin to settle.
 */
export async function retryTransfers(env: Env, max = 20): Promise<void> {
  const t = now();
  const rows = await env.DB.prepare(`SELECT w.id, w.user_id, w.amount_cents, w.created_at, u.stripe_account FROM withdrawals w JOIN users u ON u.id = w.user_id
      WHERE w.status = 'pending' AND w.method = 'stripe' AND w.created_at < ?1 AND u.stripe_account IS NOT NULL AND (w.error IS NULL OR w.error NOT LIKE 'Needs an admin%')
      ORDER BY COALESCE(w.tried_at, 0), w.created_at LIMIT ?2`).bind(t - 120000, max).all<{ id: string; user_id: string; amount_cents: number; created_at: number; stripe_account: string }>();
  for (const w of rows.results) {
    if (t - w.created_at < RETRY_KEY_MS) { await sendTransfer(env, w); continue; }
    await env.DB.prepare('UPDATE withdrawals SET tried_at = ? WHERE id = ?').bind(t, w.id).run();
    const found = await findTransfer(env, w).catch(() => undefined);
    if (found) {
      const r = await env.DB.prepare("UPDATE withdrawals SET status = 'paid', provider_ref = ?, settled_at = ?, error = NULL WHERE id = ? AND status = 'pending'").bind(found, t, w.id).run();
      if (r.meta.changes) await payoutSentMail(env, w.user_id, w.amount_cents);
    } else if (found === null) {
      await env.DB.prepare("UPDATE withdrawals SET error = ? WHERE id = ? AND status = 'pending'").bind('Needs an admin: Stripe never confirmed this transfer and none was found for it. Check the Stripe Dashboard, then mark it paid or reject it.', w.id).run();
    }
  }
}

/** The id of the Stripe transfer made for this withdrawal (its metadata names it), null when there is none. */
async function findTransfer(env: Env, w: { id: string; stripe_account: string; created_at: number }): Promise<string | null> {
  const list = await stripe<{ data: { id: string; metadata?: Record<string, string> }[] }>(env, 'GET', '/transfers', { destination: w.stripe_account, 'created[gte]': Math.floor(w.created_at / 1000) - 3600, limit: 100 });
  return list.data.find((x) => x.metadata?.withdrawal === w.id)?.id ?? null;
}

/** Returns a pending withdrawal's money to the balance, once: a withdrawal that was settled meanwhile is left alone. */
export async function reverseWithdrawal(env: Env, id: string, userId: string, amount: number, status: 'failed' | 'rejected', error: string): Promise<boolean> {
  const t = now();
  const [upd] = await env.DB.batch([
    env.DB.prepare("UPDATE withdrawals SET status = ?, error = ?, settled_at = ? WHERE id = ? AND status = 'pending'").bind(status, error.slice(0, 300), t, id),
    env.DB.prepare(`INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at)
      SELECT ?1, 'withdrawal_reversal', ?2, ?3, ?4, ?5, ?5 WHERE EXISTS (SELECT 1 FROM withdrawals WHERE id = ?3 AND status = ?6 AND settled_at = ?5)
        AND NOT EXISTS (SELECT 1 FROM ledger WHERE ref = ?3 AND kind = 'withdrawal_reversal')`).bind(userId, amount, id, status === 'failed' ? 'Withdrawal failed, returned' : 'Withdrawal rejected, returned', t, status),
  ]);
  return !!upd.meta.changes;
}

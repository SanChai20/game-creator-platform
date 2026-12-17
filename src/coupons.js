// Coupons and keys. A creator makes discount codes for their own paid game (5 to 90% off the regular price, a number of
// uses, an optional end date) and batches of single-use keys that give the game for free, for streamers, press and
// giveaways. Plain JS over a D1-shaped database (tests/coupons.mjs).
//
// Rules, enforced here and nowhere else:
//   - Only a paid game has codes. At most 20 working discount codes and 1000 working keys per game; up to 100 keys a batch.
//   - A code works while it is not switched off, not past its end date, and has uses left. Each account uses a code once.
//   - A discount comes off the regular price; during a sale the buyer pays whichever is lower. Never below 30p (GBP pence),
//     the smallest card payment.
//   - A key gives the game to a signed-in account that does not own it and did not make it. Its purchase is recorded at
//     no charge, with no credit for the creator and nothing to refund; it does not count as a sale.

export const LIMITS = { discounts: 20, keys: 1000, batch: 100, percent_min: 5, percent_max: 90, uses_max: 10000, days_max: 365, note: 80, min_charge_cents: 30 };

export class CouponError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const now = () => Date.now();
const DAY = 86400_000;
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const enc = new TextEncoder();

function canonicalEmail(raw) {
  const e = String(raw || '').trim().toLowerCase().slice(0, 254);
  const at = e.lastIndexOf('@');
  if (at <= 0) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  const plus = local.indexOf('+');
  if (plus >= 0) local = local.slice(0, plus);
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

async function abuseHashHex(secret, kind, value) {
  const key = String(secret || '') || 'hearthcade-abuse-salt';
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const norm = kind === 'email' ? canonicalEmail(value) : String(value || '').trim();
  const buf = await crypto.subtle.sign('HMAC', k, enc.encode(`deleted-abuse:${kind}:${norm}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Prevents delete-recreate coupon/key, free jam pass, and ban evasion using deleted_abuse_hashes. */
export async function checkDeletedAbuse(db, uid, t = now(), opts = {}) {
  if (!uid) return;
  const secret = opts?.secret ?? '';
  const u = await db.prepare('SELECT email FROM users WHERE id = ?').bind(uid).first();
  const cRows = (await db.prepare('SELECT card_fp FROM account_cards WHERE user_id = ?').bind(uid).all()).results || [];
  const checks = [];
  if (u?.email && !u.email.endsWith('@deleted.invalid')) checks.push(['email', await abuseHashHex(secret, 'email', u.email)]);
  for (const r of cRows) if (r.card_fp) checks.push(['card', await abuseHashHex(secret, 'card', r.card_fp)]);
  if (!checks.length) return;
  try {
    for (const [kind, hash] of checks) {
      const hit = await db.prepare('SELECT deleted_at, ban_flag FROM deleted_abuse_hashes WHERE kind = ? AND hash = ?').bind(kind, hash).first();
      if (!hit) continue;
      if (hit.ban_flag) throw new CouponError(403, 'You cannot use codes or keys on this account.', 'abuse_blocked');
      if (hit.deleted_at > t - 30 * DAY) throw new CouponError(409, 'This code cannot be used because an earlier account with your details was recently closed.', 'deleted_account_cooldown');
    }
  } catch (e) {
    if (e instanceof CouponError) throw e;
    if (/no such table/i.test(String(e?.message))) return;
    throw e;
  }
}
const randCode = (n) => { const b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map((x) => ALPHA[x % ALPHA.length]).join(''); };
const rid = (p) => p + randCode(12).toLowerCase();

/** A code as typed → its stored form: upper case letters and digits only. */
export const cleanCode = (raw) => String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24);
/** A key's stored form shown in groups of five. */
export const showKey = (code) => code.match(/.{1,5}/g).join('-');

const working = `disabled_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND uses < max_uses`;

function paidGame(p) {
  if (!p || p.status === 'removed') throw new CouponError(404, 'No such game.', 'not_found');
  if (!(p.price_cents > 0)) throw new CouponError(409, 'Codes are for paid games: this game is free.', 'free');
}

/** A discount code: { code?, percent_off, max_uses?, days?, note? }. Returns the row. */
export async function createDiscount(db, p, raw = {}, t = now()) {
  paidGame(p);
  const pct = Math.round(Number(raw.percent_off));
  if (!(pct >= LIMITS.percent_min && pct <= LIMITS.percent_max)) throw new CouponError(400, `percent_off must be ${LIMITS.percent_min} to ${LIMITS.percent_max}.`, 'bad_request');
  const uses = Math.round(Number(raw.max_uses ?? 100));
  if (!(uses >= 1 && uses <= LIMITS.uses_max)) throw new CouponError(400, `max_uses must be 1 to ${LIMITS.uses_max}.`, 'bad_request');
  const days = raw.days == null || raw.days === '' ? null : Math.round(Number(raw.days));
  if (days !== null && !(days >= 1 && days <= LIMITS.days_max)) throw new CouponError(400, `days must be 1 to ${LIMITS.days_max}.`, 'bad_request');
  const code = raw.code ? cleanCode(raw.code) : randCode(8);
  if (code.length < 4) throw new CouponError(400, 'A code has 4 to 24 letters and digits.', 'bad_request');
  const n = (await db.prepare(`SELECT COUNT(*) AS n FROM coupons WHERE project_id = ? AND kind = 'discount' AND ${working}`).bind(p.id, t).first())?.n || 0;
  if (n >= LIMITS.discounts) throw new CouponError(409, `A game has at most ${LIMITS.discounts} working discount codes. Switch one off first.`, 'too_many');
  if (await db.prepare('SELECT 1 AS x FROM coupons WHERE code = ?').bind(code).first()) throw new CouponError(409, 'That code is taken. Choose another.', 'taken');
  const row = { id: rid('cpn_'), project_id: p.id, code, kind: 'discount', percent_off: pct, max_uses: uses, uses: 0, note: String(raw.note ?? '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.note) || null, expires_at: days ? t + days * DAY : null, created_at: t };
  await db.prepare('INSERT INTO coupons (id, project_id, code, kind, percent_off, max_uses, uses, note, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)')
    .bind(row.id, p.id, code, 'discount', pct, uses, row.note, row.expires_at, t).run();
  return row;
}

/** A batch of single-use keys: { count, note? }. Returns { batch, codes }. */
export async function createKeys(db, p, raw = {}, t = now()) {
  paidGame(p);
  const count = Math.round(Number(raw.count));
  if (!(count >= 1 && count <= LIMITS.batch)) throw new CouponError(400, `count must be 1 to ${LIMITS.batch}.`, 'bad_request');
  const n = (await db.prepare(`SELECT COUNT(*) AS n FROM coupons WHERE project_id = ? AND kind = 'key' AND ${working}`).bind(p.id, t).first())?.n || 0;
  if (n + count > LIMITS.keys) throw new CouponError(409, `A game has at most ${LIMITS.keys} unused keys. ${LIMITS.keys - n} more can be made now.`, 'too_many');
  const batch = rid('kb_'), note = String(raw.note ?? '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.note) || null, codes = [];
  const stmts = [];
  for (let i = 0; i < count; i++) {
    const code = randCode(15);
    codes.push(code);
    stmts.push(db.prepare("INSERT INTO coupons (id, project_id, code, kind, max_uses, uses, batch, note, created_at) VALUES (?, ?, ?, 'key', 1, 0, ?, ?, ?)").bind(rid('key_'), p.id, code, batch, note, t));
  }
  await db.batch(stmts);
  return { batch, note, codes: codes.map(showKey) };
}

/** The game's codes: discount codes one by one, keys by batch. */
export async function listCoupons(db, pid, t = now()) {
  const discounts = (await db.prepare("SELECT id, code, percent_off, max_uses, uses, note, expires_at, created_at, disabled_at FROM coupons WHERE project_id = ? AND kind = 'discount' ORDER BY created_at DESC LIMIT 100").bind(pid).all()).results
    .map((r) => ({ ...r, working: !r.disabled_at && (!r.expires_at || r.expires_at > t) && r.uses < r.max_uses }));
  const batches = (await db.prepare("SELECT batch, note, MIN(created_at) AS created_at, COUNT(*) AS count, SUM(uses) AS used, SUM(CASE WHEN disabled_at IS NOT NULL AND uses = 0 THEN 1 ELSE 0 END) AS off FROM coupons WHERE project_id = ? AND kind = 'key' GROUP BY batch, note ORDER BY created_at DESC LIMIT 100").bind(pid).all()).results;
  return { discounts, batches };
}

/** The keys of one batch (for the creator to hand out), with whether each was used. */
export async function batchKeys(db, pid, batch) {
  return (await db.prepare("SELECT code, uses, disabled_at FROM coupons WHERE project_id = ? AND kind = 'key' AND batch = ? ORDER BY rowid").bind(pid, batch).all()).results
    .map((r) => ({ key: showKey(r.code), used: r.uses > 0, off: !!r.disabled_at }));
}

/** Switches off one discount code (id) or the unused keys of a batch (batch). */
export async function disable(db, pid, { id, batch } = {}, t = now()) {
  const r = id ? await db.prepare('UPDATE coupons SET disabled_at = ? WHERE id = ? AND project_id = ? AND disabled_at IS NULL').bind(t, id, pid).run()
    : await db.prepare("UPDATE coupons SET disabled_at = ? WHERE batch = ? AND project_id = ? AND kind = 'key' AND uses = 0 AND disabled_at IS NULL").bind(t, String(batch || ''), pid).run();
  if (!r.meta?.changes) throw new CouponError(404, 'Nothing to switch off.', 'not_found');
  return { ok: true, switched_off: r.meta.changes };
}

/** A code that works now, with its game; null when it does not. */
export async function lookup(db, raw, t = now()) {
  const code = cleanCode(raw);
  if (code.length < 4) return null;
  return db.prepare(`SELECT c.*, p.slug, p.title, p.owner_id, p.price_cents, p.status AS game_status FROM coupons c JOIN projects p ON p.id = c.project_id
      WHERE c.code = ? AND c.disabled_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?) AND c.uses < c.max_uses AND p.status = 'live' AND p.hidden_at IS NULL`).bind(code, t).first();
}

/** What the buyer pays with a discount code: off the regular price, or the sale price when lower, at least 30p.
 * @param {number} regularCents @param {number} percentOff @param {number | null} [saleCents] */
export function discounted(regularCents, percentOff, saleCents = null) {
  const off = Math.round(regularCents * (100 - percentOff) / 100);
  return Math.max(Math.min(LIMITS.min_charge_cents, regularCents), Math.min(off, saleCents ?? Infinity));
}

/** How long a checkout that carries a discount code stays open, and how long the code's use is held for it. */
export const HOLD_MS = 60 * 60_000;

/**
 * Checks a discount code for this buyer and game before checkout, and holds one of its uses for them for HOLD_MS (audit
 * M1): the uses paid for plus the uses held for other buyers never pass max_uses. Returns the coupon row.
 */
export async function checkDiscount(db, raw, p, uid, t = now(), hold = true, opts = {}) {
  const c = await lookup(db, raw, t);
  if (!c || c.kind !== 'discount' || c.project_id !== p.id) throw new CouponError(404, 'That code does not work for this game. It may have run out or ended.', 'bad_code');
  await checkDeletedAbuse(db, uid, t, opts);
  if (await db.prepare('SELECT 1 AS x FROM coupon_uses WHERE coupon_id = ? AND user_id = ?').bind(c.id, uid).first()) throw new CouponError(409, 'You already used this code.', 'used');
  if (!hold) {   // a price preview: free uses left, holds of others counted, nothing held
    const left = await db.prepare('SELECT (SELECT max_uses - uses FROM coupons WHERE id = ?1) - (SELECT COUNT(*) FROM coupon_holds WHERE coupon_id = ?1 AND user_id != ?2 AND expires_at > ?3) AS n').bind(c.id, uid, t).first();
    if (!((left?.n ?? 0) > 0)) throw new CouponError(409, 'Every use of this code is taken right now. Try again in an hour, or buy without it.', 'bad_code');
    return c;
  }
  // A payment of this buyer with this code is still on its way (a slow method, held SLOW_PAY_HOLD_MS): a new checkout
  // would cut that hold to an hour and move it to the new session, so a one-use code was paid twice (retest
  // 2026-12-14: uses=2 of max_uses=1). The code waits for that payment.
  if (await db.prepare('SELECT 1 AS x FROM coupon_holds WHERE coupon_id = ? AND user_id = ? AND expires_at > ?').bind(c.id, uid, t + HOLD_MS + 5 * 60_000).first())
    throw new CouponError(409, 'Your earlier payment with this code is still on its way. The code is yours once it arrives.', 'used');
  const held = await db.prepare(`INSERT INTO coupon_holds (coupon_id, user_id, expires_at)
      SELECT ?1, ?2, ?3 WHERE (SELECT uses FROM coupons WHERE id = ?1) + (SELECT COUNT(*) FROM coupon_holds WHERE coupon_id = ?1 AND user_id != ?2 AND expires_at > ?4) < (SELECT max_uses FROM coupons WHERE id = ?1)
      ON CONFLICT (coupon_id, user_id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)`).bind(c.id, uid, t + HOLD_MS + 5 * 60_000, t).run();
  if (!held.meta?.changes) throw new CouponError(409, 'Every use of this code is taken right now. Try again in an hour, or buy without it.', 'bad_code');
  return c;
}

/**
 * After a paid checkout that carried a discount code: the use is counted once per account, and its hold ends. The use,
 * the count and the hold's end are one batch, and the count is the number of recorded uses (audit R15 re-review): an
 * interruption between them can no longer leave a use recorded and not counted, and a replay repairs any old drift.
 */
export async function countDiscountUse(db, couponId, uid, ref, t = now()) {
  const [r] = await db.batch([
    db.prepare('INSERT INTO coupon_uses (coupon_id, user_id, ref, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').bind(couponId, uid, ref, t),
    db.prepare('UPDATE coupons SET uses = (SELECT COUNT(*) FROM coupon_uses WHERE coupon_id = ?1) WHERE id = ?1').bind(couponId),
    db.prepare('DELETE FROM coupon_holds WHERE coupon_id = ? AND (user_id = ? OR expires_at < ?)').bind(couponId, uid, t),
  ]);
  return !!r.meta?.changes;
}

/** How long a code's use stays held for a checkout that completed with a payment still on its way (a bank debit or
 *  another delayed method): Stripe settles those within days, never at checkout time. */
export const SLOW_PAY_HOLD_MS = 14 * 86400000;

/**
 * A checkout with a discount code completed but its payment has not arrived yet (audit R15 re-review): the use stays held
 * for the buyer until the payment succeeds or fails, so a second buyer cannot take the last use meanwhile and the code
 * is never used more often than its limit.
 */
export async function holdForSlowPayment(db, couponId, uid, t = now(), sessionId = null) {
  await db.prepare('INSERT INTO coupon_holds (coupon_id, user_id, expires_at, session_id) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (coupon_id, user_id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at), session_id = COALESCE(excluded.session_id, session_id)').bind(couponId, uid, t + SLOW_PAY_HOLD_MS, sessionId).run();
}

/** A checkout carrying a code was opened: the buyer's hold is this session's. */
export function holdFor(db, couponId, uid, sessionId) {
  return db.prepare('UPDATE coupon_holds SET session_id = ? WHERE coupon_id = ? AND user_id = ?').bind(sessionId, couponId, uid);
}

/** The payment of a checkout with a code failed or the checkout expired: its hold ends at once. Only the hold of that
 *  checkout (review v1 P1-04): an older session of the same buyer expiring left a newer checkout without its hold, and a
 *  one-use code was used twice. A hold not yet tied to a session ends when it runs out. */
export async function releaseHold(db, couponId, uid, sessionId) {
  if (!sessionId) return;
  await db.prepare('DELETE FROM coupon_holds WHERE coupon_id = ? AND user_id = ? AND session_id = ?').bind(couponId, uid, sessionId).run();
}

/** Redeems a key: the game is the account's, at no charge. Returns { slug, title }. */
export async function redeemKey(db, raw, uid, t = now(), opts = {}) {
  if (!uid) throw new CouponError(401, 'Sign in to redeem a key.', 'unauthenticated');
  const c = await lookup(db, raw, t);
  if (!c || c.kind !== 'key') throw new CouponError(404, 'That key does not work. It may have been used already.', 'bad_code');
  await checkDeletedAbuse(db, uid, t, opts);
  if (c.owner_id === uid) throw new CouponError(409, 'This is your own game.', 'own_game');
  if (await db.prepare("SELECT 1 AS x FROM purchases WHERE user_id = ? AND project_id = ? AND status = 'paid'").bind(uid, c.project_id).first()) throw new CouponError(409, 'You already own this game. Keep the key for someone else.', 'owned');
  // The key's use, the game and the use's record are one batch (review v1 P1-05): a Worker stopped between taking the key
  // and writing the game left the key used up and nothing owned. Of two accounts redeeming it at once, only one gets it.
  const pid = 'pur_' + randCode(20).toLowerCase();
  let took;
  try {
    [took] = await db.batch([
      db.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) SELECT ?, ?, ?, ?, 0, 0, 0, 'key', ?, 'paid', ? WHERE EXISTS (SELECT 1 FROM coupons WHERE id = ? AND uses < max_uses AND disabled_at IS NULL)")
        .bind(pid, uid, c.project_id, c.owner_id, 'key:' + c.id, t, c.id),
      db.prepare('UPDATE coupons SET uses = uses + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM purchases WHERE id = ?)').bind(c.id, pid),
      db.prepare('INSERT INTO coupon_uses (coupon_id, user_id, ref, at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM purchases WHERE id = ?) ON CONFLICT DO NOTHING').bind(c.id, uid, pid, t, pid),
    ]);
  } catch (e) {
    // bought or redeemed at the same moment: nothing was written, the key stays unused
    if (/UNIQUE/i.test(String(e?.message))) throw new CouponError(409, 'You already own this game. Keep the key for someone else.', 'owned');
    throw e;
  }
  if (!took.meta?.changes) throw new CouponError(409, 'That key was just used.', 'bad_code');
  return { slug: c.slug, title: c.title, project_id: c.project_id };
}

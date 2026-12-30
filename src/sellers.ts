// Creators' selling accounts (docs/connect-usd.md, docs/stripe.md). A creator sells their games and build skills on their own
// Stripe account: Connect, Accounts v2, the Express Dashboard, direct charges. The creator is the merchant of record;
// Stripe checks who they are, takes its fees from their account, pays the money out to their bank, makes their tax forms
// and carries negative balances (Managed Risk). The platform never holds a creator's money and never sees their bank or
// identity details: all it keeps is the account's id, its country, and whether it can take payments now.
//
// `fees_collector` and `losses_collector` are fixed when an account is created, and so is its country. An account that
// never sold anything can be dropped and opened again in another country; once it has a sale it stays, so that refunds
// always find it, unless Stripe says it is closed.
import { AppError, bad, type Env, type User } from './env';
import { rateLimit } from './auth';
import { keptFeeSql, keptGrossSql } from './earnings';
import { sellerCountries, sellerCountryOpen } from './regions';
import { sellerAccountConfiguration } from './seller-countries.js';
import { getSettings, type Settings } from './settings';
import { isAccountId, stripeV2 } from './stripe';
import { requireSafe } from './safety';
import { now, sha256 } from './util';

/** The Creator Distribution Agreement a creator accepts before their selling account is opened (web/src/legal). Bump it
 *  when its terms change: creators are asked to accept the new version on the Earnings page. */
export const SELLER_AGREEMENT_VERSION = '2026-12-22.connect-1';

/** What Stripe says about a selling account now. */
export interface SellerStatus {
  /** it can take card payments */
  ready: boolean;
  /** Stripe is waiting for something from the creator (Stripe's own reviews are not theirs to act on) */
  requirements_due: boolean;
  /** closed for good: it cannot sell or be opened again */
  closed: boolean;
  /** Stripe has turned it down */
  rejected: boolean;
}

export async function sellerStatus(env: Env, account: string): Promise<SellerStatus> {
  const a = await stripeV2<any>(env, 'GET', `/core/accounts/${encodeURIComponent(account)}`, { include: ['configuration.merchant', 'requirements'] });
  const card = String(a?.configuration?.merchant?.capabilities?.card_payments?.status || '');
  const due = (a?.requirements?.entries || []).some((e: any) => e?.awaiting_action_from === 'user' && ['currently_due', 'past_due'].includes(String(e?.minimum_deadline?.status || '')));
  return { ready: card === 'active' && !a?.closed, requirements_due: due && !a?.closed, closed: !!a?.closed, rejected: card === 'rejected' };
}

const saveStatus = (env: Env, account: string, st: Pick<SellerStatus, 'ready' | 'requirements_due'>) =>
  env.DB.prepare('UPDATE users SET stripe_charges_enabled = ?, stripe_requirements_due = ? WHERE stripe_account = ?').bind(st.ready ? 1 : 0, st.requirements_due ? 1 : 0, account).run();

/** A creator's selling account as their own pages show it. */
export interface SellerView {
  has_account: boolean; ready: boolean; requirements_due: boolean; country: string | null;
  /** the way in is locked, because the creator said someone else changed their account (src/safety.ts) */
  locked: boolean;
  /** the account never sold anything, so it can be dropped to pick another country */
  can_reset: boolean;
  agreement: { version: string; accepted: boolean; accepted_at: number | null };
  /** where an account can be opened now, and the country the creator gave with their license */
  countries: string[]; suggested_country: string | null;
}

const CHECKOUT_IN_FLIGHT_MS = 24 * 3600_000;
const resetSeqKey = (userId: string) => `_seller_reset_seq:${userId}`;

async function getResetSeq(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(resetSeqKey(userId)).first<{ value: string }>();
  const n = Number(r?.value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function bumpResetSeqStmt(env: Env, userId: string) {
  return env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', ?2)
     ON CONFLICT(key) DO UPDATE SET value = CAST(COALESCE(CAST(value AS INTEGER), 0) + 1 AS TEXT), updated_at = ?2`,
  ).bind(resetSeqKey(userId), now());
}

export async function sellerView(env: Env, s: Pick<Settings, 'seller_countries'>, userId: string): Promise<SellerView> {
  const cutoff = now() - CHECKOUT_IN_FLIGHT_MS;
  const r = await env.DB.prepare(`SELECT u.stripe_account, u.stripe_country, u.stripe_charges_enabled, u.stripe_requirements_due, u.seller_agreement_version, u.seller_agreement_at, u.selling_locked_at,
      (SELECT d.country FROM license_declarations d WHERE d.user_id = u.id ORDER BY d.created_at DESC LIMIT 1) AS declared,
      (EXISTS (SELECT 1 FROM purchases p WHERE p.stripe_account = u.stripe_account)
        OR EXISTS (SELECT 1 FROM skill_purchases k WHERE k.stripe_account = u.stripe_account)
        OR EXISTS (SELECT 1 FROM orders o WHERE o.status = 'open' AND (o.stripe_account = u.stripe_account OR (o.stripe_account IS NULL AND o.owner_id = u.id)))
        OR EXISTS (SELECT 1 FROM checkout_sessions cs WHERE cs.stripe_account = u.stripe_account AND cs.created_at > ?2 AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = cs.order_id AND o.status IN ('expired', 'failed', 'blocked', 'blocked_seller', 'blocked_refunded')))) AS in_use
    FROM users u WHERE u.id = ?1`).bind(userId, cutoff)
    .first<{ stripe_account: string | null; stripe_country: string | null; stripe_charges_enabled: number; stripe_requirements_due: number; seller_agreement_version: string | null; seller_agreement_at: number | null; selling_locked_at: number | null; declared: string | null; in_use: number }>();
  const countries = sellerCountries(s.seller_countries), declared = String(r?.declared || '').toUpperCase();
  return {
    has_account: !!r?.stripe_account, ready: !!r?.stripe_account && !!r.stripe_charges_enabled, requirements_due: !!r?.stripe_account && !!r.stripe_requirements_due,
    country: r?.stripe_country || null, locked: r?.selling_locked_at != null, can_reset: !!r?.stripe_account && !r.in_use,
    agreement: { version: SELLER_AGREEMENT_VERSION, accepted: r?.seller_agreement_version === SELLER_AGREEMENT_VERSION, accepted_at: r?.seller_agreement_at ?? null },
    countries, suggested_country: countries.includes(declared) ? declared : null,
  };
}

/** Records that a creator accepted the current Creator Distribution Agreement. */
export async function acceptAgreement(env: Env, userId: string): Promise<void> {
  await env.DB.prepare('UPDATE users SET seller_agreement_version = ?1, seller_agreement_at = ?2 WHERE id = ?3 AND seller_agreement_version IS NOT ?1').bind(SELLER_AGREEMENT_VERSION, now(), userId).run();
}

const EARNINGS = '/console/earnings';

/**
 * Opens a creator's selling account, or goes on with one already open: the link to Stripe's own onboarding page, where the
 * creator gives their identity, bank account and tax details to Stripe. A link works once and only for a few minutes, so
 * a new one is made each time. The account is an individual's in their own legal name (docs/connect-usd.md).
 */
export async function openSeller(env: Env, u: User, input: { country?: unknown; agree?: unknown }, origins: { play: string; creator: string }): Promise<{ url: string }> {
  await rateLimit(env, 'selleracct:' + u.id, 10, 3600);
  await requireSafe(env, u.id);
  const cur = await env.DB.prepare(`SELECT u.stripe_account, u.seller_agreement_version, (SELECT rc.finding_level FROM risk_cases rc WHERE rc.creator_id = u.id) AS finding_level FROM users u WHERE u.id = ?`)
    .bind(u.id).first<{ stripe_account: string | null; seller_agreement_version: string | null; finding_level: number | null }>();
  let account = cur?.stripe_account || null;
  if (!account) {
    const s = await getSettings(env);
    // no new selling account while neither games nor build skills can be sold, or for a creator who may not sell again
    if (!s.paid_games_enabled && !s.paid_skills_enabled) throw new AppError(409, 'Selling is turned off on this platform right now.', 'selling_off');
    if ((cur?.finding_level ?? 0) >= 4) throw new AppError(409, 'This account can no longer sell on this platform.', 'seller_barred');
    const country = String(input.country || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) throw bad('Choose the country you live in and sell from.');
    if (!sellerCountryOpen(s.seller_countries, country)) throw new AppError(400, 'Selling accounts are not available in that country yet.', 'seller_country_closed');
    if (cur?.seller_agreement_version !== SELLER_AGREEMENT_VERSION && input.agree !== true) throw new AppError(400, 'Accept the Creator Distribution Agreement to open a selling account.', 'agreement_required');
    if (input.agree === true) await acceptAgreement(env, u.id);
    const body = {
      contact_email: u.email, display_name: u.name.slice(0, 100), dashboard: 'express',
      identity: { country: country.toLowerCase(), entity_type: 'individual' },
      defaults: {
        responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' },
        profile: { product_description: 'Browser games and game-building guides sold on HearthCade', business_url: `${origins.play}/u/${encodeURIComponent(u.id)}` },
      },
      configuration: sellerAccountConfiguration(),
      metadata: { user_id: u.id },
    };
    // The same request on the same day opens one account, however often it is sent (a double click, a lost answer),
    // while resetting increments a durable per-user sequence so re-opening the same country on the same UTC day gets a
    // fresh key instead of replaying a closed or abandoned account.
    const resetSeq = await getResetSeq(env, u.id);
    const key = `seller:${u.id}:${(await sha256(JSON.stringify(body))).slice(0, 24)}:${Math.floor(now() / 86400000)}${resetSeq > 0 ? `:r${resetSeq}` : ''}`;
    const made = await stripeV2<{ id: string }>(env, 'POST', '/core/accounts', body, key);
    if (!isAccountId(made?.id)) throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_error');
    // Only the first account sticks: two clicks at once cannot leave the creator pointing at an account they did not set up.
    await env.DB.prepare('UPDATE users SET stripe_account = ?, stripe_country = ?, stripe_charges_enabled = 0, stripe_requirements_due = 1 WHERE id = ? AND stripe_account IS NULL').bind(made.id, country, u.id).run();
    account = (await env.DB.prepare('SELECT stripe_account FROM users WHERE id = ?').bind(u.id).first<{ stripe_account: string }>())!.stripe_account;
  }
  const link = await stripeV2<{ url: string }>(env, 'POST', '/core/account_links', {
    account,
    use_case: { type: 'account_onboarding', account_onboarding: { collection_options: { fields: 'eventually_due' }, refresh_url: `${origins.creator}${EARNINGS}?seller=retry`, return_url: `${origins.creator}${EARNINGS}?seller=done` } },
  });
  return { url: link.url };
}

/**
 * The creator's Express Dashboard: balance, payouts to their bank, payments, refunds, disputes and tax forms. A link works
 * once and for 5 minutes; an expired one comes back to the Earnings page, which makes a new one. Never tied to a creator
 * license: the money in there is the creator's.
 */
export async function sellerDashboard(env: Env, u: User, origins: { creator: string }): Promise<{ url: string }> {
  await rateLimit(env, 'sellerdash:' + u.id, 30, 3600);
  if (!u.stripe_account) throw new AppError(409, 'Set up your selling account first: buyers pay you there.', 'seller_setup_required');
  await requireSafe(env, u.id);
  const link = await stripeV2<{ url: string }>(env, 'POST', '/core/account_links', {
    account: u.stripe_account,
    use_case: { type: 'account_dashboard', account_dashboard: { refresh_url: `${origins.creator}${EARNINGS}?dashboard=1` } },
  });
  return { url: link.url };
}

/** Whether Stripe says an account is gone: closed, or not one this key can reach (opened in the other mode). */
async function accountGone(env: Env, account: string): Promise<boolean> {
  try { return (await sellerStatus(env, account)).closed; }
  catch (e) { if ((e as AppError)?.code === 'seller_other_mode') return true; throw e; }
}

/**
 * Drops a selling account that never sold anything, so a creator who picked the wrong country, or moved, starts again with
 * the right one. An account with sales stays, so its refunds and disputes are always found from the creator, unless Stripe
 * says it is closed for good: every sale keeps the id of the account it was paid to.
 */
export async function resetSeller(env: Env, u: User): Promise<void> {
  await rateLimit(env, 'sellerreset:' + u.id, 5, 86400);
  if (!u.stripe_account) throw new AppError(409, 'Set up your selling account first: buyers pay you there.', 'seller_setup_required');
  await requireSafe(env, u.id);
  const cutoff = now() - CHECKOUT_IN_FLIGHT_MS;
  const drop = (gone: boolean) => env.DB.prepare(`UPDATE users SET stripe_account = NULL, stripe_country = NULL, stripe_charges_enabled = 0, stripe_requirements_due = 0 WHERE id = ?1 AND stripe_account = ?2
      ${gone ? '' : `AND NOT EXISTS (SELECT 1 FROM purchases WHERE stripe_account = ?2)
      AND NOT EXISTS (SELECT 1 FROM skill_purchases WHERE stripe_account = ?2)
      AND NOT EXISTS (SELECT 1 FROM orders WHERE status = 'open' AND (stripe_account = ?2 OR (stripe_account IS NULL AND owner_id = ?1)))
      AND NOT EXISTS (SELECT 1 FROM checkout_sessions cs WHERE cs.stripe_account = ?2 AND cs.created_at > ?3 AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = cs.order_id AND o.status IN ('expired', 'failed', 'blocked', 'blocked_seller', 'blocked_refunded')))`}`)
    .bind(...(gone ? [u.id, u.stripe_account] : [u.id, u.stripe_account, cutoff])).run();
  if ((await drop(false)).meta.changes) {
    await bumpResetSeqStmt(env, u.id).run();
    return;
  }
  if (await accountGone(env, u.stripe_account) && (await drop(true)).meta.changes) {
    await bumpResetSeqStmt(env, u.id).run();
    return;
  }
  const sold = await env.DB.prepare('SELECT 1 FROM purchases WHERE stripe_account = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE stripe_account = ?1 LIMIT 1').bind(u.stripe_account).first();
  if (!sold) {
    throw new AppError(409, 'A buyer has a checkout in progress on this selling account. Wait for it to finish or expire before changing countries.', 'seller_checkout_open');
  }
  throw new AppError(409, 'This selling account already has sales, so its country cannot be changed. Contact support to move it.', 'seller_in_use');
}

/** Reads the creator's own account back from Stripe (the return from onboarding, the Refresh button). */
export async function refreshSeller(env: Env, u: User): Promise<SellerStatus & { other_mode?: boolean }> {
  if (!u.stripe_account) return { ready: false, requirements_due: false, closed: false, rejected: false };
  await rateLimit(env, 'sellerstatus:' + u.id, 60, 3600);
  try {
    const st = await sellerStatus(env, u.stripe_account);
    await saveStatus(env, u.stripe_account, st);
    return st;
  } catch (e) {
    if ((e as AppError)?.code !== 'seller_other_mode') throw e;
    await saveStatus(env, u.stripe_account, { ready: false, requirements_due: false });
    return { ready: false, requirements_due: false, closed: false, rejected: false, other_mode: true };
  }
}

/** The creator behind a selling account whose state changed, and whether it just stopped taking payments. */
export interface SellerChange { userId: string; ready: boolean; was: boolean; status: SellerStatus }

/**
 * A change Stripe reported about a creator's account (a thin v2.core.account event). The event says only which account to
 * look at, so the account is read back and nothing in the event's body is trusted. Null for an account nobody here has.
 */
export async function syncSeller(env: Env, account: string, closed = false): Promise<SellerChange | null> {
  if (!isAccountId(account)) return null;
  const u = await env.DB.prepare('SELECT id, stripe_charges_enabled FROM users WHERE stripe_account = ?').bind(account).first<{ id: string; stripe_charges_enabled: number }>();
  if (!u) return null;
  const status: SellerStatus = closed ? { ready: false, requirements_due: false, closed: true, rejected: false } : await sellerStatus(env, account);
  await saveStatus(env, account, status);
  return { userId: u.id, ready: status.ready, was: !!u.stripe_charges_enabled, status };
}

/** Whether a connected account named by a payment event is one creators here sell, or have sold, on. */
export async function knownSellerAccount(env: Env, account: string): Promise<boolean> {
  return !!(await env.DB.prepare(`SELECT 1 FROM users WHERE stripe_account = ?1 UNION ALL SELECT 1 FROM purchases WHERE stripe_account = ?1
    UNION ALL SELECT 1 FROM skill_purchases WHERE stripe_account = ?1 UNION ALL SELECT 1 FROM checkout_sessions WHERE stripe_account = ?1 LIMIT 1`).bind(account).first());
}

export interface SellerRow {
  user_id: string; name: string; email: string; status: string; account: string | null; country: string | null; ready: number; requirements_due: number;
  /** the agreement this creator accepted, and whether it is the current one */
  agreement_version: string | null; agreement_at: number | null; agreement_current: number;
  /** set after the creator said a change to their account was not them: the way into the selling account is locked */
  locked_at: number | null;
  /** games and build skills with a price now, and what they sold (USD, refunds taken off) with HearthCade's part of it */
  priced: number; sales: number; gross_cents: number; fee_cents: number;
}

/** Creators who sell, or could, for Admin, Money: everyone with a selling account, a locked one, or something with a price.
 *  Locked ones come first, then those with something priced whose account takes no payments. */
export async function sellerList(env: Env, o: { q?: string; limit: number; offset: number }): Promise<{ sellers: SellerRow[]; total: number }> {
  const q = String(o.q || '').trim().slice(0, 200);
  const from = `FROM users u LEFT JOIN (SELECT owner_id, SUM(CASE WHEN price_cents > 0 THEN 1 ELSE 0 END) + SUM(CASE WHEN skill_price_cents > 0 THEN 1 ELSE 0 END) AS n
      FROM projects WHERE status != 'removed' AND (price_cents > 0 OR skill_price_cents > 0) GROUP BY owner_id) g ON g.owner_id = u.id
    WHERE (u.stripe_account IS NOT NULL OR u.selling_locked_at IS NOT NULL OR g.n > 0) AND (?1 = '' OR instr(lower(u.email), lower(?1)) > 0 OR instr(lower(u.name), lower(?1)) > 0 OR instr(lower(u.stripe_account), lower(?1)) > 0)`;
  const sold = (table: string) => `SELECT COUNT(*) AS n, COALESCE(SUM(${keptGrossSql()}), 0) AS gross, COALESCE(SUM(${keptFeeSql()}), 0) AS fee FROM ${table} WHERE owner_id = x.id AND status = 'paid' AND provider = 'stripe' AND currency = 'usd'`;
  const [rows, tot] = await Promise.all([
    env.DB.prepare(`SELECT x.*, (SELECT n FROM (${sold('purchases')})) + (SELECT n FROM (${sold('skill_purchases')})) AS sales,
        (SELECT gross FROM (${sold('purchases')})) + (SELECT gross FROM (${sold('skill_purchases')})) AS gross_cents,
        (SELECT fee FROM (${sold('purchases')})) + (SELECT fee FROM (${sold('skill_purchases')})) AS fee_cents
      FROM (SELECT u.id, u.id AS user_id, u.name, u.email, u.status, u.stripe_account AS account, u.stripe_country AS country, u.stripe_charges_enabled AS ready, u.stripe_requirements_due AS requirements_due,
          u.seller_agreement_version AS agreement_version, u.seller_agreement_at AS agreement_at, (u.seller_agreement_version IS ?2) AS agreement_current, u.selling_locked_at AS locked_at, COALESCE(g.n, 0) AS priced
        ${from} ORDER BY (u.selling_locked_at IS NULL), (COALESCE(g.n, 0) = 0 OR u.stripe_charges_enabled = 1), u.created_at DESC, u.id LIMIT ?3 OFFSET ?4) x`)
      .bind(q, SELLER_AGREEMENT_VERSION, o.limit, o.offset).all<SellerRow & { id?: string }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n ${from}`).bind(q).first<{ n: number }>(),
  ]);
  return { sellers: rows.results.map(({ id: _, ...r }) => r), total: tot?.n || 0 };
}

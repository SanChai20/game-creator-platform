// Layer 2 Orders, Purchases, Watch Tickets & Stripe Fulfilment Domain Service.
import { AppError, bad, forbidden, type Env, type Project, type User } from '../env';
import type { Ctx } from '../auth';
import { claimMark, ipHash, releaseMark, userById } from '../auth';
import { getSettings, type Settings } from '../settings';
import {
  CURRENCY,
  FEE_POLICY,
  MIN_CHARGE_CENTS,
  commissionBps,
  isPurchaseActiveStatus,
  money,
  orderStatusKey,
  split,
  usd,
} from '../contracts/commerce';
import { OPERATOR, DEFAULT_BRAND } from '../contracts/game';
import { CHECKOUT_LOCALE, sellerNote } from '../checkout-text';
import { orderMismatch } from '../checkout-checks';
import { atPaidFloor, checkoutExpiry } from '../sales';
import { acquire, release } from '../locks';
import { prohibitedAddress, prohibitedPlace, requestPlace } from '../regions';
import { pageLang } from '../consent-text';
import { getProject } from '../projects';
import { accessFor } from '../collab';
import { can } from '../collab-core';
import {
  applyDispute,
  earlyFraudWarning,
  freeSkillShared,
  normalizeCountry,
  owns,
  recordPaymentFailure,
  recordPurchase,
  sellerBlock,
  type LostDispute,
  type StripeDispute,
} from '../earnings';
import {
  purchaseHistory,
  recordStripeRefund,
  refundFailedAlert,
  refundStates,
  settleStripeRefunds,
  syncRefund,
  syncStripeRefunds,
  type PurchaseRow,
  type StripeRefund,
} from '../refunds';
import { casesOfPurchases } from '../purchase-help';
import { followLicenseRefunds, grantLicense, isPlan, syncLicense, syncLicenseStmt } from '../license';
import { followGiveBack, recordGiveBack } from '../give-back';
import {
  HOLD_MS as COUPON_HOLD_MS,
  SLOW_PAY_HOLD_MS,
  countDiscountUse,
  holdFor,
  holdForSlowPayment,
  releaseHold,
} from '../coupons.js';
import { MIN_COMMISSION_BPS, maxSubsidyPercent } from '../jam-prizes';
import { giftBlocker, giftDelivered } from '../gifts';
import { saleStopped } from '../risk';
import { returnDisputeFee, returnRefundFees } from '../platform-fees';
import { pushTo, socialHub } from '../social';
// @ts-ignore plain JS module
import { areFriends } from '../social-rules.js';
import { moneyAlertMail, saleDisputeMail } from '../mail';
import { retryInbox } from '../stripe-inbox';
import { isAccountId, stripe } from '../stripe';
import { now, parseJson, rid, token } from '../util';

export const WATCH_TICKET_TTL_MS = 120_000;

export interface WatchTicketRow {
  ticket: string;
  game_id: string;
  user_id: string | null;
  scope: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

/** Mints a short-lived scoped watch ticket for spectating/watching a game room. */
export async function mintWatchTicket(
  env: Env,
  opts: { gameId: string; userId: string | null; scope: string; ttlMs?: number },
): Promise<{ ticket: string; expires_at: number; scope: string }> {
  const t = now();
  const ttl = Math.max(10_000, Math.min(600_000, opts.ttlMs ?? WATCH_TICKET_TTL_MS));
  const expires_at = t + ttl;
  const ticket = 'wt_' + token(24);
  const scope = String(opts.scope || 'watch').slice(0, 120);
  await env.DB.prepare(
    'INSERT INTO watch_tickets (ticket, game_id, user_id, scope, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
  )
    .bind(ticket, opts.gameId, opts.userId, scope, t, expires_at)
    .run();
  return { ticket, expires_at, scope };
}

/** Verifies (and optionally consumes) a scoped watch ticket. */
export async function verifyWatchTicket(
  env: Env,
  ticket: string,
  opts: { gameId: string; userId?: string | null; consume?: boolean },
): Promise<WatchTicketRow | null> {
  if (!ticket || typeof ticket !== 'string' || ticket.length > 128) return null;
  const t = now();
  if (opts.consume) {
    return env.DB.prepare(
      'UPDATE watch_tickets SET used_at = ?1 WHERE ticket = ?2 AND game_id = ?3 AND expires_at > ?1 AND used_at IS NULL AND (user_id IS NULL OR user_id = ?4) RETURNING *',
    )
      .bind(t, ticket, opts.gameId, opts.userId || '')
      .first<WatchTicketRow>()
      .catch(() => null);
  }
  return env.DB.prepare(
    'SELECT * FROM watch_tickets WHERE ticket = ?1 AND game_id = ?2 AND expires_at > ?3 AND used_at IS NULL AND (user_id IS NULL OR user_id = ?4)',
  )
    .bind(ticket, opts.gameId, t, opts.userId || '')
    .first<WatchTicketRow>()
    .catch(() => null);
}

/** Authorizes the viewer to spectate a friend's room or game match and mints a scoped watch ticket. */
/** Friends asked for their presence at once when a viewer asks to watch a room (F7). */
const WATCH_FRIEND_PAGE = 25;

export async function authorizeAndMintWatchTicket(
  env: Env,
  user: User,
  project: Pick<Project, 'id' | 'slug' | 'owner_id' | 'status' | 'price_cents'>,
  opts: { friendId?: string; room?: string },
): Promise<{ ticket: string; expires_at: number; scope: string; room: string }> {
  if (opts.friendId) {
    const friendId = String(opts.friendId).trim();
    if (!/^[A-Za-z0-9_-]{2,64}$/.test(friendId)) {
      throw bad('Unknown player.');
    }
    if (!(await areFriends(env.DB, user.id, friendId))) {
      throw new AppError(404, 'Only friends can watch.', 'not_friends');
    }
    const info = env.SOCIAL ? await socialHub(env, friendId).watchInfo(user.id).catch(() => null) : null;
    if (!info || info.game.id !== project.id) {
      throw new AppError(409, 'There is nothing to watch right now.', 'not_watchable');
    }
    const room = info.room;
    const minted = await mintWatchTicket(env, {
      gameId: project.id,
      userId: user.id,
      scope: `watch:${room}`,
    });
    return { ...minted, room };
  }
  const room = typeof opts.room === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/.test(opts.room) ? opts.room : '';
  if (!room) {
    throw new AppError(409, 'There is nothing to watch right now.', 'not_watchable');
  }
  const isOwnerOrAdmin = user.id === project.owner_id || user.role === 'admin';
  let authorized = isOwnerOrAdmin;
  if (!authorized) {
    const access = await accessFor(env, user, project);
    if (can(access, 'view')) {
      authorized = true;
    } else {
      const paidOwned = project.price_cents > 0 && (await owns(env, user.id, project.id));
      const paidAllowed = project.price_cents === 0 || paidOwned;
      if (paidAllowed) {
        const seat = await env.DB.prepare(
          'SELECT 1 FROM match_seats WHERE project_id = ? AND user_id = ? AND match_id = ? LIMIT 1',
        )
          .bind(project.id, user.id, room)
          .first()
          .catch(() => null);
        if (seat) {
          authorized = true;
        } else {
          const activeRoom = await env.DB.prepare(
            'SELECT 1 FROM room_presence WHERE project_id = ? AND room = ? AND players > 0 LIMIT 1',
          )
            .bind(project.id, room)
            .first()
            .catch(() => null);
          if (activeRoom) {
            if (paidOwned) {
              authorized = true;
            } else {
              // A friend lets a viewer watch only the room the friend is sharing now (review 2026-12-20 F7): the friend's
              // own presence names that room (SocialHub watchInfo, which also honours "don't show what I play"). Asked
              // only of friends with an open session of this game.
              // a friend seated in this very match (the room is the match id)
              const seated = await env.DB.prepare(
                'SELECT 1 FROM friendships f JOIN match_seats ms ON ms.user_id = f.friend_id WHERE f.user_id = ?1 AND ms.project_id = ?2 AND ms.match_id = ?3 LIMIT 1',
              )
                .bind(user.id, project.id, room)
                .first()
                .catch(() => null);
              if (seated) authorized = true;
              else if (env.SOCIAL) {
                // Every such friend is asked, a page at a time in friend-id order, until one shares this room: a
                // fixed cut-off wrongly refused a viewer whose sharing friend fell past it (re-review 2026-12-21).
                // A friend list is capped (friends_max), so this ends.
                const since = now() - 30 * 60_000;
                let after = '';
                for (;;) {
                  const page = await env.DB.prepare(
                    `SELECT DISTINCT f.friend_id FROM friendships f JOIN plays pl ON pl.user_id = f.friend_id
                     WHERE f.user_id = ?1 AND pl.project_id = ?2 AND pl.closed = 0 AND f.friend_id > ?4
                       AND MAX(pl.started_at, pl.last_beat_at, COALESCE(pl.seen_at, 0), COALESCE(pl.renewed_at, 0)) > ?3
                     ORDER BY f.friend_id LIMIT ?5`,
                  )
                    .bind(user.id, project.id, since, after, WATCH_FRIEND_PAGE)
                    .all<{ friend_id: string }>()
                    .catch(() => ({ results: [] as { friend_id: string }[] }));
                  const ids = page.results.map((r) => r.friend_id);
                  const infos = await Promise.all(ids.map((id) => socialHub(env, id).watchInfo(user.id).catch(() => null)));
                  if (infos.some((info) => info && info.game.id === project.id && info.room === room)) {
                    authorized = true;
                    break;
                  }
                  if (ids.length < WATCH_FRIEND_PAGE) break;
                  after = ids[ids.length - 1];
                }
              }
            }
          }
        }
      }
    }
  }
  if (!authorized) {
    throw forbidden();
  }
  const minted = await mintWatchTicket(env, {
    gameId: project.id,
    userId: user.id,
    scope: `watch:${room}`,
  });
  return { ...minted, room };
}

/**
 * Server-side filtered and paginated buyer purchase history (`GET /me/purchases`).
 * `status === 'paid'` matches `'paid'`, `'dispute_won'`, `'won_duplicate'`.
 * `status === 'refunded'` matches `'refunded'`.
 */
export async function getBuyerPurchasesPage(
  env: Env,
  s: Settings,
  userId: string,
  origin: string,
  opts: { status?: string | null; limit?: number; offset?: number; paged?: boolean },
) {
  const rawStatus = String(opts.status || '').trim().toLowerCase();
  const statusFilter = rawStatus && rawStatus !== 'all' ? rawStatus : null;

  if (!statusFilter) {
    const h = await purchaseHistory(
      env,
      s,
      userId,
      origin,
      opts.paged ? { limit: opts.limit, offset: opts.offset } : undefined,
    );
    const cases = await casesOfPurchases(env, userId, h.purchases.map((x) => x.id));
    return {
      ...h,
      purchases: h.purchases.map((x) => ({
        ...x,
        status_key: orderStatusKey({ status: x.status }),
        help: cases.get(x.id) || null,
      })),
      help_escalate_hours: s.purchase_help_escalate_hours,
    };
  }

  // Server-side SQL status filtering
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 200)));
  const offset = Math.max(0, Math.min(200_000, Math.floor(opts.offset ?? 0)));
  const page = Math.floor(offset / limit) + 1;

  const statusCond =
    statusFilter === 'paid'
      ? "x.status IN ('paid', 'dispute_won', 'won_duplicate')"
      : statusFilter === 'refunded'
        ? "x.status = 'refunded'"
        : 'x.status = ?2';
  const extraBind = statusFilter !== 'paid' && statusFilter !== 'refunded' ? [statusFilter] : [];

  const gameBase =
    "(x.user_id = ?1 AND NOT (x.gifted_by IS NOT NULL AND x.status = 'refunded')) OR (x.gifted_by = ?1 AND x.duplicate = 0 AND x.status = 'refunded' AND EXISTS (SELECT 1 FROM refund_requests qr WHERE qr.purchase_id = x.id AND qr.origin = 'removal'))";
  const gameWhere = `(${gameBase}) AND ${statusCond}`;
  const skillWhere = `x.user_id = ?1 AND ${statusCond}`;

  const limIdx = extraBind.length ? 3 : 2;
  const offIdx = extraBind.length ? 4 : 3;

  const [slice, tot] = await Promise.all([
    env.DB.prepare(
      `SELECT id, item, created_at FROM (
        SELECT x.id, 'game' AS item, x.created_at FROM purchases x JOIN projects p ON p.id = x.project_id WHERE ${gameWhere}
        UNION ALL
        SELECT x.id, 'skill' AS item, x.created_at FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE ${skillWhere}
      ) ORDER BY created_at DESC, id DESC LIMIT ?${limIdx} OFFSET ?${offIdx}`,
    )
      .bind(userId, ...extraBind, limit, offset)
      .all<{ id: string; item: 'game' | 'skill'; created_at: number }>(),
    env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM purchases x JOIN projects p ON p.id = x.project_id WHERE ${gameWhere}) +
        (SELECT COUNT(*) FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE ${skillWhere}) AS n`,
    )
      .bind(userId, ...extraBind)
      .first<{ n: number }>(),
  ]);

  const gameIds = slice.results.filter((r) => r.item === 'game').map((r) => r.id);
  const skillIds = slice.results.filter((r) => r.item === 'skill').map((r) => r.id);
  const [games, skills] = await Promise.all([
    gameIds.length
      ? env.DB.prepare(
          'SELECT x.*, p.title, p.slug, p.cover_key FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.id IN (SELECT value FROM json_each(?))',
        )
          .bind(JSON.stringify(gameIds))
          .all<PurchaseRow & { title: string; slug: string; cover_key: string | null; refunded_at: number | null }>()
      : Promise.resolve({
          results: [] as (PurchaseRow & { title: string; slug: string; cover_key: string | null; refunded_at: number | null })[],
        }),
    skillIds.length
      ? env.DB.prepare(
          'SELECT x.id, x.price_cents, x.status, x.provider, x.created_at, p.title, p.slug, p.cover_key FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE x.id IN (SELECT value FROM json_each(?))',
        )
          .bind(JSON.stringify(skillIds))
          .all<{
            id: string;
            price_cents: number;
            status: string;
            provider: string;
            created_at: number;
            title: string;
            slug: string;
            cover_key: string | null;
          }>()
      : Promise.resolve({
          results: [] as {
            id: string;
            price_cents: number;
            status: string;
            provider: string;
            created_at: number;
            title: string;
            slug: string;
            cover_key: string | null;
          }[],
        }),
  ]);

  const states = await refundStates(env, s, userId, games.results);
  const cover = (key: string | null) => (key ? `${origin}/api/media/${key}` : null);
  const peerIds = [
    ...new Set(games.results.flatMap((g) => (g.gifted_by === userId ? [g.user_id] : g.gifted_by ? [g.gifted_by] : []))),
  ];
  const names = new Map<string, { id: string; name: string }>();
  if (peerIds.length) {
    for (const u of (
      await env.DB.prepare('SELECT id, name, status FROM users WHERE id IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(peerIds))
        .all<{ id: string; name: string; status: string }>()
    ).results) {
      names.set(u.id, { id: u.id, name: u.status === 'active' ? u.name : 'Deleted account' });
    }
  }
  const removalReqs = gameIds.length
    ? new Set(
        (
          await env.DB.prepare(
            "SELECT purchase_id FROM refund_requests WHERE origin = 'removal' AND status = 'refunded' AND purchase_id IN (SELECT value FROM json_each(?))",
          )
            .bind(JSON.stringify(gameIds))
            .all<{ purchase_id: string }>()
        ).results.map((r) => r.purchase_id),
      )
    : new Set<string>();

  const stripInternal = <T extends { unconfirmed?: boolean; review_reason?: string | null }>(st: T) => {
    const { unconfirmed: _u, review_reason: _r, ...rest } = st;
    return rest;
  };

  const byGame = new Map(
    games.results.map((g) => [
      g.id,
      {
        id: g.id,
        item: 'game' as const,
        title: g.title,
        slug: g.slug,
        cover: cover(g.cover_key),
        price_cents: g.price_cents,
        status: g.status,
        status_key: orderStatusKey({ status: g.status }),
        active: isPurchaseActiveStatus(g.status),
        gift: g.provider !== 'stripe' || !!g.gifted_by,
        gifted_by: g.user_id === userId && g.gifted_by ? names.get(g.gifted_by) ?? null : null,
        gifted_to: g.gifted_by === userId ? names.get(g.user_id) ?? null : null,
        takedown_refund: g.gifted_by === userId && removalReqs.has(g.id),
        created_at: g.created_at,
        refunded_at: g.refunded_at ?? null,
        refund: stripInternal(states.get(g.id)!),
      },
    ]),
  );
  const bySkill = new Map(
    skills.results.map((k) => [
      k.id,
      {
        id: k.id,
        item: 'skill' as const,
        title: k.title,
        slug: k.slug,
        cover: cover(k.cover_key),
        price_cents: k.price_cents,
        status: k.status,
        status_key: orderStatusKey({ status: k.status }),
        active: isPurchaseActiveStatus(k.status),
        gift: k.provider !== 'stripe',
        created_at: k.created_at,
        refunded_at: null,
        refund: null,
      },
    ]),
  );
  const rawList = slice.results
    .map((r) => (r.item === 'game' ? byGame.get(r.id) : bySkill.get(r.id)))
    .filter((x): x is NonNullable<typeof x> => !!x);
  const cases = await casesOfPurchases(env, userId, rawList.map((x) => x.id));
  const purchases = rawList.map((x) => ({ ...x, help: cases.get(x.id) || null }));
  const total = tot?.n || 0;
  return {
    purchases,
    total,
    page,
    per_page: limit,
    pages: Math.max(1, Math.ceil(total / limit)),
    policy: { window_hours: s.refund_window_hours, max_play_minutes: s.refund_max_play_minutes },
    help_escalate_hours: s.purchase_help_escalate_hours,
  };
}

/**
 * Who sells a project, the Stripe account buyers pay, and whether it can be sold now. The creator sells their own game or
 * build skill (docs/connect-usd.md): their selling account must be able to take payments, the creator must not be
 * suspended, barred or paused for a review (sellerBlock), and the game not stopped by a hiding risk finding.
 */
export async function sellerOf(env: Env, projectId: string): Promise<{ name: string; account: string | null; ready: boolean }> {
  const o = await env.DB.prepare(
    `SELECT u.name, u.stripe_account, p.owner_id, p.hidden_reason,
      (SELECT finding_level FROM risk_cases rc WHERE rc.creator_id = u.id) AS finding_level FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id = ?`,
  )
    .bind(projectId)
    .first<{ name: string; stripe_account: string | null; owner_id: string; hidden_reason: string | null; finding_level: number | null }>();
  const ready =
    !!o && isAccountId(o.stripe_account) && !saleStopped(o.hidden_reason, o.finding_level) && !(await sellerBlock(env, o.owner_id));
  return { name: o?.name || '', account: ready ? o!.stripe_account : null, ready };
}

/**
 * What a sale of `amount` cents costs the creator at the platform and what they keep before Stripe's own fee. A discount
 * HearthCade funds (`subsidy`) comes out of the platform's fee, so the creator gets what the undiscounted price gives.
 * Stripe takes an application fee only when it is above 0 and below the payment.
 */
export function orderSplit(amount: number, subsidy: number, bps: number): { fee: number; creator: number } {
  const fee = Math.max(0, Math.min(amount - 1, split(amount + subsidy, bps).platform - subsidy));
  return { fee, creator: amount - fee };
}

export type CheckoutOpts = {
  open?: boolean;
  listCents?: number;
  owner?: string;
  beneficiary?: string;
  digitalGoods?: boolean;
  closeBy?: number;
  giftFor?: string;
  returnOrigin?: string;
  onSlot?: () => Promise<void>;
};

const PROMO_HOLD_MS = COUPON_HOLD_MS;

async function holdPromoForSlowPayment(
  db: D1Database,
  orderId: string | null | undefined,
  sessionId: string | null | undefined,
  t = now(),
): Promise<void> {
  if (orderId) {
    await db
      .prepare('UPDATE promo_holds SET expires_at = MAX(expires_at, ?1), session_id = COALESCE(?2, session_id) WHERE order_id = ?3')
      .bind(t + SLOW_PAY_HOLD_MS, sessionId || null, orderId)
      .run();
  } else if (sessionId) {
    await db
      .prepare('UPDATE promo_holds SET expires_at = MAX(expires_at, ?1) WHERE session_id = ?2')
      .bind(t + SLOW_PAY_HOLD_MS, sessionId)
      .run();
  }
}

/**
 * A checkout completed with its payment still on its way (a slow payment method): its code and promotion stay held for
 * the buyer while the payment can still arrive. Only while its order is still open (review 2026-12-19 B6): a late
 * completed(unpaid) event, or the buyer reloading the success page, after the payment failed or succeeded held a
 * limited code again for 14 days.
 */
async function holdForSlowSession(env: Env, session: any): Promise<void> {
  const orderId = session?.metadata?.order_id ? String(session.metadata.order_id) : null, sessionId = session?.id ? String(session.id) : null;
  const order = orderId || sessionId
    ? await env.DB.prepare('SELECT status FROM orders WHERE id = ?1 OR (?1 IS NULL AND session_id = ?2) LIMIT 1').bind(orderId, sessionId).first<{ status: string }>()
    : null;
  if (order && order.status !== 'open') return;
  // (a checkout recorded before orders existed: its sale, once paid, ends the wait too)
  if (!order && sessionId && (await env.DB.prepare("SELECT 1 FROM purchases WHERE provider_ref = ? AND provider = 'stripe' LIMIT 1").bind(sessionId).first())) return;
  if (session?.metadata?.coupon_id && session?.metadata?.user_id) {
    await holdForSlowPayment(env.DB, session.metadata.coupon_id, session.metadata.user_id, undefined, session.id);
  }
  if (session?.metadata?.promo_id || orderId) await holdPromoForSlowPayment(env.DB, orderId, sessionId);
}

async function releasePromoHold(
  db: D1Database,
  orderId: string | null | undefined,
  sessionId: string | null | undefined,
): Promise<void> {
  if (orderId) {
    await db.prepare('DELETE FROM promo_holds WHERE order_id = ?').bind(orderId).run();
  } else if (sessionId) {
    await db.prepare('DELETE FROM promo_holds WHERE session_id = ?').bind(sessionId).run();
  }
}

/**
 * Opens Stripe Checkout. A creator license is the platform's own sale, on the platform's account. A game, a gift or a
 * build skill is the creator's sale: a direct charge on their connected account (the Stripe-Account header), with the
 * platform's commission as the application fee. The order and the session both keep the account, which is how the return
 * from Checkout, refunds and disputes find the payment again.
 */
export async function checkout(
  c: Ctx,
  u: User,
  name: string,
  amount: number,
  metadata: Record<string, string>,
  back: string,
  o: CheckoutOpts = {},
) {
  const kind = metadata.kind;
  const skill = kind === 'skill';
  const gift = kind === 'gift';
  const platformSale = kind === 'creator_fee';
  const settings = await getSettings(c.env);
  if (!settings.usd_prices_confirmed) {
    throw new AppError(409, 'Purchases open again shortly: prices are being set in US dollars.', 'prices_unconfirmed');
  }
  if (!Number.isInteger(amount) || amount < MIN_CHARGE_CENTS) {
    throw new AppError(409, 'This price is below the smallest card payment.', 'price_too_low');
  }
  if (o.owner && o.owner === u.id) {
    throw new AppError(409, 'You made this game. Paying for a copy of your own game is not possible.', 'own_game');
  }
  const place = requestPlace(c.req.raw);
  if (place && prohibitedPlace(place.country, place.region)) {
    throw new AppError(451, 'Paid purchases are not available in your country or region.', 'sale_prohibited');
  }
  let account: string | null = null;
  let sellerName = '';
  if (!platformSale) {
    const seller = await sellerOf(c.env, metadata.project_id);
    if (!seller.ready || !seller.account) throw new AppError(409, 'This game is not for sale right now.', 'not_for_sale');
    account = seller.account;
    sellerName = seller.name;
    amount = atPaidFloor(amount, o.listCents ?? amount, settings.min_paid_price_cents);
    if (amount < settings.min_paid_price_cents) {
      throw new AppError(
        409,
        `This price is below the lowest price the store accepts (${usd(settings.min_paid_price_cents)}).`,
        'price_below_minimum',
        usd(settings.min_paid_price_cents),
      );
    }
  }
  let consentAt: number | null = null;
  if (o.digitalGoods) {
    const b = await c.req.json<{ consent?: unknown }>().catch(() => ({} as { consent?: unknown }));
    if (b.consent !== true) {
      throw new AppError(400, 'Confirm that you want access right away and give up the 14-day right to cancel.', 'consent_required');
    }
    consentAt = now();
  }
  const origin = c.get('origin');
  const backOrigin = o.returnOrigin || origin;
  const brand = settings.brand_name || DEFAULT_BRAND;
  const lang = pageLang(c.req.raw);
  const saleKind = platformSale
    ? ('license' as const)
    : skill
      ? ('skill' as const)
      : gift
        ? ('gift' as const)
        : ('game' as const);
  const baseBps = commissionBps(settings, saleKind, !!o.open);
  const orderId = 'ord_' + rid(20);
  const t0 = now();
  const baseDiscount = metadata.coupon_id
    ? { coupon: metadata.coupon_id }
    : metadata.bundle_id
      ? { bundle: metadata.bundle_id }
      : metadata.sale_regular_cents
        ? { sale: true }
        : null;
  const creatorDiscount = baseDiscount ? Math.max(0, (o.listCents ?? amount) - amount) : 0;

  const slot = await acquire(c.env, `checkout:${u.id}:${saleKind}:${metadata.project_id || ''}:${o.beneficiary || u.id}`, 60_000);
  if (!slot) throw new AppError(409, 'Your checkout is already opening. Try again in a moment.', 'checkout_opening');
  try {
    if (o.onSlot) await o.onSlot();
    return await openCheckout();
  } finally {
    await release(c.env, slot).catch(() => {});
  }

  async function openCheckout() {
    type ActivePromoRow = {
      id: string;
      kind: 'commission_bps' | 'subsidy_pool';
      value_int: number;
      cap_cents: number;
      spent_cents: number;
      starts_at: number;
      ends_at: number;
    };
    let activePromo: ActivePromoRow | null = null;
    let promoId: string | null = null;
    let effAmount = amount;
    let effBps = baseBps;
    let subsidy = 0;
    let promoHoldCents = 0;
    let discountObj: Record<string, unknown> | null = baseDiscount ? { ...baseDiscount, funded_by: 'creator' } : null;

    // Phase 1B commercial promos apply ONLY to direct paid game purchases (never gifts, skills, or licenses) when enabled.
    // Both kinds come out of the platform's own fee: a lower commission, or a discount of at most the commission.
    if (saleKind === 'game' && settings.jam_commercial_promos_enabled && metadata.project_id) {
      activePromo = await c.env.DB.prepare(
        `SELECT id, kind, value_int, cap_cents, spent_cents, starts_at, ends_at
         FROM project_promos
         WHERE project_id = ?1 AND kind IN ('commission_bps', 'subsidy_pool')
           AND status = 'active' AND revoked_at IS NULL AND starts_at <= ?2 AND ends_at > ?2
         LIMIT 1`,
      )
        .bind(metadata.project_id, t0)
        .first<ActivePromoRow>();
      if (activePromo) {
        const otherHeldRow = await c.env.DB.prepare(
          `SELECT COALESCE(SUM(h.held_cents), 0) AS n
           FROM promo_holds h LEFT JOIN orders o ON o.id = h.order_id
           WHERE h.promo_id = ?1 AND h.expires_at > ?2
             AND NOT (h.user_id = ?3 AND o.status = 'open' AND o.project_id = ?4 AND o.kind = 'game')`,
        )
          .bind(activePromo.id, t0, u.id, metadata.project_id)
          .first<{ n: number }>();
        const otherHeld = Number(otherHeldRow?.n || 0);
        if (activePromo.kind === 'commission_bps') {
          const candBps = Math.max(MIN_COMMISSION_BPS, Math.min(baseBps, Math.round(activePromo.value_int)));
          if (candBps >= MIN_COMMISSION_BPS && candBps < baseBps) {
            const saved = Math.max(0, split(amount, baseBps).platform - split(amount, candBps).platform);
            const fits = activePromo.cap_cents === 0 || activePromo.spent_cents + otherHeld + saved <= activePromo.cap_cents;
            if (fits) {
              promoId = activePromo.id;
              effBps = candBps;
              promoHoldCents = saved;
              discountObj = {
                ...(baseDiscount || {}),
                promo: activePromo.id,
                promo_kind: 'commission_bps',
                base_bps: baseBps,
                funded_by: 'platform',
              };
            }
          }
        } else if (activePromo.kind === 'subsidy_pool' && activePromo.cap_cents > 0) {
          const alreadyPaidSub = await c.env.DB.prepare(
            "SELECT 1 FROM orders WHERE user_id = ?1 AND promo_id = ?2 AND status = 'paid' AND platform_subsidy_cents > 0 LIMIT 1",
          )
            .bind(u.id, activePromo.id)
            .first();
          if (!alreadyPaidSub) {
            const maxPct = maxSubsidyPercent(baseBps);
            const pct = Math.min(Math.max(0, Math.round(activePromo.value_int)), maxPct);
            const floorCents = Math.max(MIN_CHARGE_CENTS, settings.min_paid_price_cents || 0);
            const candSub = pct > 0 && amount > floorCents ? Math.min(Math.floor((amount * pct) / 100), amount - floorCents) : 0;
            if (candSub > 0 && activePromo.spent_cents + otherHeld + candSub <= activePromo.cap_cents) {
              promoId = activePromo.id;
              subsidy = candSub;
              effAmount = amount - candSub;
              promoHoldCents = candSub;
              discountObj = {
                ...(baseDiscount || {}),
                promo: activePromo.id,
                promo_kind: 'subsidy_pool',
                funded_by: 'platform',
              };
            }
          }
        }
      }
    }

    const prevDiscount = discountObj ? JSON.stringify(discountObj) : '';
    const openOrders = (
      await c.env.DB.prepare(
        `SELECT id, session_id, stripe_account, amount_cents, currency, commission_bps, discount, promo_id, platform_subsidy_cents, created_at FROM orders
         WHERE user_id = ? AND kind = ? AND COALESCE(project_id, '') = ? AND COALESCE(beneficiary_id, '') = ? AND status = 'open' AND session_id IS NOT NULL AND created_at > ?
         ORDER BY created_at DESC LIMIT 5`,
      )
        .bind(u.id, saleKind, metadata.project_id || '', o.beneficiary || u.id, t0 - SLOW_PAY_HOLD_MS)
        .all<{
          id: string;
          session_id: string;
          stripe_account: string | null;
          amount_cents: number;
          currency: string;
          commission_bps: number;
          discount: string | null;
          promo_id: string | null;
          platform_subsidy_cents: number | null;
          created_at: number;
        }>()
    ).results;
    const prev =
      openOrders.find(
        (r) =>
          r.amount_cents === effAmount &&
          r.currency === CURRENCY &&
          (r.stripe_account || null) === account &&
          r.commission_bps === effBps &&
          (r.discount || '') === prevDiscount &&
          (r.promo_id || '') === (promoId || '') &&
          (r.platform_subsidy_cents || 0) === subsidy &&
          r.created_at > t0 - 23 * 3600000,
      ) || null;
    if (prev && (!o.digitalGoods || consentAt)) {
      const old = await stripe<{ status: string; payment_status?: string; url: string | null }>(
        c.env,
        'GET',
        `/checkout/sessions/${encodeURIComponent(prev.session_id)}`,
        {},
        { account: prev.stripe_account },
      ).catch(() => null);
      if (old?.status === 'open' && old.url) {
        if (metadata.coupon_id) await holdFor(c.env.DB, metadata.coupon_id, u.id, prev.session_id).run();
        if (prev.promo_id) await c.env.DB.prepare('UPDATE promo_holds SET session_id = ? WHERE order_id = ?').bind(prev.session_id, prev.id).run();
        return c.json({ url: old.url, reused: true });
      }
      if (old?.status === 'complete' && old.payment_status === 'unpaid') {
        const prevCoupon = parseJson<{ coupon?: string }>(prev.discount, {}).coupon;
        if (prevCoupon) await holdForSlowPayment(c.env.DB, prevCoupon, u.id, t0, prev.session_id as any);
        if (prev.promo_id) await holdPromoForSlowPayment(c.env.DB, prev.id, prev.session_id, t0);
        throw new AppError(409, 'Your earlier payment is still being processed. Wait for it to finish before trying again.', 'checkout_unpaid');
      }
      if (old?.status === 'expired') {
        await c.env.DB.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'open'").bind(prev.id).run();
        const prevCoupon = parseJson<{ coupon?: string }>(prev.discount, {}).coupon;
        if (prevCoupon && prevCoupon !== metadata.coupon_id) await releaseHold(c.env.DB, prevCoupon, u.id, prev.session_id);
        else if (prevCoupon && prevCoupon === metadata.coupon_id) {
          await c.env.DB.prepare('UPDATE coupon_holds SET session_id = NULL WHERE coupon_id = ? AND user_id = ? AND session_id = ?')
            .bind(prevCoupon, u.id, prev.session_id)
            .run();
        }
        if (prev.promo_id) await releasePromoHold(c.env.DB, prev.id, prev.session_id);
      }
      if (!old) {
        throw new AppError(503, 'Your earlier checkout could not be checked just now. Try again in a moment.', 'checkout_unknown');
      }
    }
    for (const ord of openOrders) {
      if (ord.id === prev?.id) continue;
      const sOld = await stripe<{ status: string; payment_status?: string }>(
        c.env,
        'GET',
        `/checkout/sessions/${encodeURIComponent(ord.session_id)}`,
        {},
        { account: ord.stripe_account },
      ).catch(() => null);
      if (sOld?.status === 'complete' && sOld.payment_status === 'unpaid') {
        const ordCoupon = parseJson<{ coupon?: string }>(ord.discount, {}).coupon;
        if (ordCoupon) await holdForSlowPayment(c.env.DB, ordCoupon, u.id, t0, ord.session_id as any);
        if (ord.promo_id) await holdPromoForSlowPayment(c.env.DB, ord.id, ord.session_id, t0);
        throw new AppError(409, 'Your earlier payment is still being processed. Wait for it to finish before trying again.', 'checkout_unpaid');
      }
      if (sOld?.status === 'expired') {
        await c.env.DB.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'open'").bind(ord.id).run();
        const ordCoupon = parseJson<{ coupon?: string }>(ord.discount, {}).coupon;
        if (ordCoupon && ordCoupon !== metadata.coupon_id) await releaseHold(c.env.DB, ordCoupon, u.id, ord.session_id);
        else if (ordCoupon && ordCoupon === metadata.coupon_id) {
          await c.env.DB.prepare('UPDATE coupon_holds SET session_id = NULL WHERE coupon_id = ? AND user_id = ? AND session_id = ?')
            .bind(ordCoupon, u.id, ord.session_id)
            .run();
        }
        if (ord.promo_id) await releasePromoHold(c.env.DB, ord.id, ord.session_id);
      }
    }

    // a creator license is the platform's own sale: the whole price is its own, and there is no application fee
    const splitOf = (cents: number, funded: number, bps: number) => (platformSale ? { fee: cents, creator: 0 } : orderSplit(cents, funded, bps));
    let sp = splitOf(effAmount, subsidy, effBps);
    await c.env.DB.prepare(
      `INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_cents, amount_cents, discount, creator_discount_cents, platform_subsidy_cents, commission_bps, open_implementation, fee_policy, platform_cents, creator_cents, consent_at, created_at, buyer_ip_hash, promo_id, stripe_account)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        orderId,
        u.id,
        saleKind,
        metadata.project_id || null,
        o.beneficiary || u.id,
        platformSale ? null : o.owner || null,
        CURRENCY,
        o.listCents ?? amount,
        effAmount,
        discountObj ? JSON.stringify(discountObj) : null,
        creatorDiscount,
        subsidy,
        effBps,
        o.open ? 1 : 0,
        FEE_POLICY,
        sp.fee,
        sp.creator,
        consentAt,
        t0,
        await ipHash(c.env, c.req.raw),
        promoId,
        account,
      )
      .run();

    let stripeExpSec: number | undefined = o.closeBy ? checkoutExpiry(o.closeBy, t0) : undefined;
    if (promoId && activePromo) {
      const rawCloseBy = Math.min(o.closeBy ?? Infinity, t0 + PROMO_HOLD_MS, activePromo.ends_at);
      const promoStripeExpSec = checkoutExpiry(rawCloseBy, t0);
      const promoHoldExp = promoStripeExpSec * 1000 + 5 * 60_000;
      const holdId = 'ph_' + rid(16);
      const held = await c.env.DB.prepare(
        `INSERT INTO promo_holds (id, promo_id, order_id, user_id, held_cents, expires_at, session_id, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7
         WHERE EXISTS (
           SELECT 1 FROM project_promos pr
           WHERE pr.id = ?2 AND pr.status = 'active' AND pr.revoked_at IS NULL AND pr.starts_at <= ?7 AND pr.ends_at > ?7
             AND (
               (pr.kind = 'commission_bps' AND pr.cap_cents = 0)
               OR (pr.cap_cents > 0 AND pr.spent_cents + COALESCE((SELECT SUM(h.held_cents) FROM promo_holds h WHERE h.promo_id = ?2 AND h.expires_at > ?7), 0) + ?5 <= pr.cap_cents)
             )
         )
         AND (?8 != 'subsidy_pool' OR (
           NOT EXISTS (SELECT 1 FROM promo_holds uh WHERE uh.promo_id = ?2 AND uh.user_id = ?4 AND uh.expires_at > ?7)
           AND NOT EXISTS (SELECT 1 FROM orders uo WHERE uo.user_id = ?4 AND uo.promo_id = ?2 AND uo.status = 'paid' AND uo.platform_subsidy_cents > 0)
         ))`,
      )
        .bind(holdId, promoId, orderId, u.id, promoHoldCents, promoHoldExp, t0, activePromo.kind)
        .run();
      if (!held.meta.changes) {
        // Budget exhausted or buyer already holds a subsidized order: fall back cleanly to standard terms on this order
        promoId = null;
        effAmount = amount;
        effBps = baseBps;
        subsidy = 0;
        discountObj = baseDiscount ? { ...baseDiscount, funded_by: 'creator' } : null;
        sp = splitOf(effAmount, 0, effBps);
        await c.env.DB.prepare(
          'UPDATE orders SET amount_cents = ?, discount = ?, platform_subsidy_cents = 0, commission_bps = ?, platform_cents = ?, creator_cents = ?, promo_id = NULL WHERE id = ?',
        )
          .bind(effAmount, discountObj ? JSON.stringify(discountObj) : null, effBps, sp.fee, sp.creator, orderId)
          .run();
      } else {
        stripeExpSec = promoStripeExpSec;
      }
    }

    // Tax on the platform's own sale (a creator license) is the platform's to collect; on a creator's sale it is theirs,
    // in their own Stripe account.
    const taxOn = platformSale && !!settings.stripe_tax_enabled;
    const taxCode = String(settings.tax_code_license || '').trim();
    const meta = {
      ...metadata,
      order_id: orderId,
      ...(promoId ? { promo_id: promoId } : {}),
      ...(consentAt ? { immediate_access_consent_at: new Date(consentAt).toISOString() } : {}),
    };
    let session: { id: string; url: string };
    try {
      session = await stripe<{ id: string; url: string }>(
        c.env,
        'POST',
        '/checkout/sessions',
        {
          // Stripe's Managed Payments (Stripe as merchant of record) is on by default for a new account's own sales, so
          // it is turned off per session; a creator's connected account never has it.
          ...(account ? {} : { managed_payments: { enabled: false } }),
          locale: CHECKOUT_LOCALE[lang],
          mode: 'payment',
          integration_identifier: 'hearthcade_checkout_kqzvmrtd',
          client_reference_id: u.id,
          customer_email: u.email,
          metadata: meta,
          payment_intent_data: { metadata: meta, ...(account && sp.fee > 0 ? { application_fee_amount: sp.fee } : {}) },
          line_items: {
            0: {
              quantity: 1,
              price_data: {
                currency: CURRENCY,
                unit_amount: effAmount,
                ...(taxOn ? { tax_behavior: 'inclusive' } : {}),
                product_data: {
                  name,
                  description: `Sold by ${account ? sellerName.slice(0, 80) : OPERATOR.name} on ${brand}`,
                  ...(taxOn && taxCode ? { tax_code: taxCode } : {}),
                },
              },
            },
          },
          billing_address_collection: 'required',
          ...(taxOn ? { automatic_tax: { enabled: true } } : {}),
          adaptive_pricing: { enabled: true },
          excluded_payment_method_types: { 0: 'alipay' },
          custom_text: {
            submit: {
              message: sellerNote(lang, {
                brand,
                operator: OPERATOR.name,
                origin,
                creator: account ? sellerName : undefined,
                waiver: !!consentAt,
                skill,
                giftFor: gift ? o.giftFor : undefined,
              }),
            },
          },
          success_url: `${backOrigin}${back}${back.includes('?') ? '&' : '?'}paid={CHECKOUT_SESSION_ID}`,
          cancel_url: `${backOrigin}${back}`,
          ...(stripeExpSec ? { expires_at: stripeExpSec } : {}),
        },
        { idempotencyKey: orderId, account },
      );
    } catch (err) {
      if (promoId) await releasePromoHold(c.env.DB, orderId, null).catch(() => {});
      await c.env.DB.prepare("UPDATE orders SET status = 'failed' WHERE id = ? AND status = 'open'").bind(orderId).run().catch(() => {});
      throw err;
    }

    await c.env.DB.batch([
      c.env.DB.prepare(
        'INSERT OR IGNORE INTO checkout_sessions (id, user_id, kind, consent_at, created_at, order_id, currency, stripe_account) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(session.id, u.id, kind, consentAt, now(), orderId, CURRENCY, account),
      c.env.DB.prepare('UPDATE orders SET session_id = ? WHERE id = ?').bind(session.id, orderId),
      ...(metadata.coupon_id ? [holdFor(c.env.DB, metadata.coupon_id, u.id, session.id)] : []),
      ...(promoId ? [c.env.DB.prepare('UPDATE promo_holds SET session_id = ? WHERE order_id = ?').bind(session.id, orderId)] : []),
    ]);
    return c.json({ url: session.url });
  }
}

/** The Checkout Session behind a creator license payment: always on the platform's own account. */
async function creatorFeeSession(env: Env, paymentIntent: string): Promise<string | null> {
  const list = await stripe<{ data: { id: string }[] }>(env, 'GET', '/checkout/sessions', {
    payment_intent: paymentIntent,
    limit: 1,
  });
  return list.data[0]?.id || null;
}

/** A lost dispute on a creator license payment takes the license back. */
async function revokeCreatorFee(env: Env, paymentIntent: string): Promise<void> {
  const sid = await creatorFeeSession(env, paymentIntent);
  if (!sid) return;
  const pay = await env.DB.prepare("SELECT id, user_id, status FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'")
    .bind(sid)
    .first<{ id: string; user_id: string; status: string }>();
  if (pay?.status !== 'paid') return;
  await env.DB.batch([
    env.DB.prepare("UPDATE payments SET status = 'disputed' WHERE id = ? AND status = 'paid'").bind(pay.id),
    syncLicenseStmt(env, pay.user_id),
  ]);
  await syncLicense(env, pay.user_id);
}

async function settleLicenseRefunds(env: Env, pi: string, total?: number, currency?: string | null): Promise<void> {
  if (
    await env.DB.prepare(
      'SELECT 1 FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1',
    )
      .bind(pi)
      .first()
  ) {
    return;
  }
  const sid = await creatorFeeSession(env, pi);
  const pay = sid
    ? await env.DB.prepare("SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'")
        .bind(sid)
        .first<{ id: string; user_id: string; status: string; amount_cents: number; currency: string | null }>()
    : null;
  if (!pay) return;
  await followLicenseRefunds(
    env,
    pay,
    pi,
    total,
    (lines) => moneyAlertMail(env, 'a failed license refund met another license', lines),
    currency,
  );
}

/** A dispute on a creator license payment decided for the platform gives the license back. */
async function restoreCreatorFee(env: Env, paymentIntent: string): Promise<void> {
  const sid = await creatorFeeSession(env, paymentIntent);
  if (!sid) return;
  const pay = await env.DB.prepare("SELECT id, user_id, status FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'")
    .bind(sid)
    .first<{ id: string; user_id: string; status: string }>();
  if (pay?.status !== 'disputed') return;
  await env.DB.batch([
    env.DB.prepare("UPDATE payments SET status = 'paid' WHERE id = ? AND status = 'disputed'").bind(pay.id),
    syncLicenseStmt(env, pay.user_id),
  ]);
  await syncLicense(env, pay.user_id);
}

/**
 * Makes sure the sale behind a payment is recorded before a refund or a dispute is applied to it: Stripe does not promise
 * the order of its events. Read from the account the payment was made on.
 */
async function syncPayment(env: Env, paymentIntent: string, account: string | null): Promise<void> {
  const list = await stripe<{ data: any[] }>(
    env,
    'GET',
    '/checkout/sessions',
    { payment_intent: paymentIntent, limit: 1 },
    { account },
  );
  if (list.data[0]) await applySession(env, list.data[0], account, false);
}

async function giveBackDuplicate(env: Env, pi: string, session: any, buyer: string, account: string | null): Promise<number | null> {
  const t = await orderTerms(env, session);
  await recordGiveBack(env, {
    userId: buyer,
    sessionId: session.id,
    paymentIntent: pi,
    account,
    amount: Number(session.amount_total || 0),
    currency: t.currency || CURRENCY,
    presentment: t.presentment,
    orderId: t.orderId,
  });
  const sid = String(session.id);
  const r = await refundDuplicate(env, pi, sid, account);
  if (!r?.id) return null;
  const { newlyFailed } = await recordStripeRefund(env, { ...r, payment_intent: pi, account });
  if (newlyFailed) await refundFailedAlert(env);
  await followGiveBack(env, pi);
  return r.status === 'succeeded' ? now() : null;
}

/** Gives a second payment straight back. On a creator's account the platform's fee goes back to the creator with it. */
async function refundDuplicate(env: Env, pi: string, sessionId: string, account: string | null): Promise<StripeRefund> {
  return stripe<StripeRefund>(
    env,
    'POST',
    '/refunds',
    { payment_intent: pi, reason: 'duplicate', metadata: { session: sessionId }, ...withFee(account) },
    { idempotencyKey: 'dup:' + sessionId, account },
  );
}

async function orderTerms(env: Env, session: any) {
  const orderId = String(session?.metadata?.order_id || '') || null;
  const order = orderId
    ? await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
        .bind(orderId)
        .first<{
          commission_bps: number;
          fee_policy: string;
          amount_cents: number;
          open_implementation: number;
          platform_subsidy_cents: number;
          platform_cents: number;
          kind: string;
          user_id: string;
          project_id: string | null;
          beneficiary_id: string | null;
          currency: string | null;
        }>()
    : null;
  const pd = session?.presentment_details;
  const currency = String(session?.currency || '').toLowerCase();
  const mismatch = order ? orderMismatch(session, order, orderId!, currency) : null;
  return {
    ...(mismatch ? { amountMismatch: mismatch } : {}),
    currency,
    orderId: order ? orderId : null,
    ...(order
      ? {
          commissionBps: order.commission_bps,
          feePolicy: order.fee_policy,
          openImplementation: !!order.open_implementation,
          subsidyCents: order.platform_subsidy_cents || 0,
          feeCents: order.platform_cents || 0,
        }
      : {}),
    presentment:
      pd?.presentment_currency && String(pd.presentment_currency).toLowerCase() !== currency
        ? { currency: String(pd.presentment_currency), amount: Number(pd.presentment_amount) }
        : null,
    buyerCountry: normalizeCountry(session?.customer_details?.address?.country),
  };
}

/**
 * Refunds a paid Checkout that must not become a sale: billed from a prohibited place, or the seller can no longer sell
 * this (barred, taken down, the game or the gift no longer available). Idempotent: the decision is kept on the order
 * (blocked / blocked_seller), or, for a Checkout whose order row is gone, as a remembered mark, and the refund is keyed.
 *
 * The checks run from the Checkout Session itself (its billing address and metadata) whenever no sale was recorded for
 * it, also when it has no order, its order row is missing or the order is no longer open (review 2026-12-19: an expired
 * order, or none, let a prohibited place or a barred seller through). `undeliverable` refunds a gift that could not be
 * delivered after the checks passed (review 2026-12-19: the payment was kept and nothing delivered).
 */
export async function blockedRefund(
  env: Env,
  session: any,
  pi: string | null,
  account: string | null,
  undeliverable = false,
): Promise<'blocked_refunded' | 'blocked_refund_pending' | 'unavailable_refunded' | 'unavailable_refund_pending' | null> {
  if (!pi || !session?.id) return null;
  const sid = String(session.id);
  const m = session?.metadata || {};
  const orderId = String(m.order_id || '') || null;
  const order = orderId
    ? await env.DB.prepare('SELECT kind, user_id, beneficiary_id, status, owner_id, project_id, created_at FROM orders WHERE id = ?')
        .bind(orderId)
        .first<{
          kind: string;
          user_id: string;
          beneficiary_id: string | null;
          status: string;
          owner_id: string | null;
          project_id: string | null;
          created_at: number;
        }>()
    : null;
  const markKey = `blocked_checkout:${sid}`;
  const mark = order
    ? null
    : await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ? AND reset_at > ?').bind(markKey, now()).first<{ n: number }>();
  let seller = undeliverable || order?.status === 'blocked_seller' || mark?.n === 1;
  const decided = seller || order?.status === 'blocked' || order?.status === 'blocked_refunded' || mark?.n === 2;
  if (!decided) {
    // an order that went on to a sale (paid, refunded, disputed) belongs to that sale
    if (order && !['open', 'expired', 'failed'].includes(order.status)) return null;
    const kind = String(order?.kind || m.kind || '');
    if (!['game', 'gift', 'skill', 'creator_fee'].includes(kind)) return null;
    // a sale already recorded for this Checkout (a replay) is never undone here
    const sold = await env.DB.prepare(
      "SELECT 1 FROM purchases WHERE provider_ref = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE provider_ref = ?1 UNION ALL SELECT 1 FROM payments WHERE provider_ref = ?1 AND kind = 'creator_fee' LIMIT 1",
    )
      .bind(sid)
      .first();
    if (sold) return null;
    const address = session?.customer_details?.address || null;
    seller = !prohibitedAddress(address) && (await sellerCannotSell(env, session, order, kind, account));
    if (!seller && !prohibitedAddress(address)) return null;
  }
  if (!order && !mark) {
    // no order row to keep the decision on: it is remembered for the Checkout, so a replay gives back the same way
    await env.DB.prepare('INSERT OR IGNORE INTO rate_limits (k, n, reset_at) VALUES (?, ?, ?)').bind(markKey, seller ? 1 : 2, now() + 400 * 86400_000).run();
    seller = (await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ?').bind(markKey).first<{ n: number }>())?.n === 1 || seller;
  }
  if (order && ['open', 'expired', 'failed'].includes(order.status)) {
    const address = session?.customer_details?.address || null;
    await env.DB.prepare("UPDATE orders SET status = ?, buyer_country = COALESCE(?, buyer_country) WHERE id = ? AND status IN ('open', 'expired', 'failed')")
      .bind(seller ? 'blocked_seller' : 'blocked', normalizeCountry(address?.country), orderId)
      .run();
  }
  if (!decided || undeliverable) {
    if (m.coupon_id && m.user_id) await releaseHold(env.DB, m.coupon_id, m.user_id, sid);
    await releasePromoHold(env.DB, orderId, sid);
  }
  const pd = session?.presentment_details;
  const own = String(session?.currency || CURRENCY).toLowerCase();
  const cur =
    pd?.presentment_currency && String(pd.presentment_currency).toLowerCase() !== own
      ? String(pd.presentment_currency).toLowerCase()
      : own;
  const total = cur === own ? Number(session?.amount_total || 0) : Number(pd.presentment_amount || 0);
  const sums = async () =>
    (await env.DB.prepare(
      "SELECT COALESCE(SUM(CASE WHEN status = 'succeeded' THEN amount ELSE 0 END), 0) AS done, COALESCE(SUM(CASE WHEN status IN ('succeeded', 'pending', 'requires_action') THEN amount ELSE 0 END), 0) AS live FROM stripe_refunds WHERE payment_intent = ?1 AND COALESCE(lower(currency), ?2) = ?2",
    )
      .bind(pi, cur)
      .first<{ done: number; live: number }>()) || { done: 0, live: 0 };
  const t = await orderTerms(env, session);
  await recordGiveBack(env, {
    userId: String(session?.metadata?.user_id || session?.client_reference_id || ''),
    sessionId: session.id,
    paymentIntent: pi,
    account,
    amount: Number(session?.amount_total || 0),
    currency: own,
    presentment: t.presentment,
    orderId,
  });
  let { done, live } = await sums();
  const left = total - live;
  if (left > 0) {
    const country = String(session?.customer_details?.address?.country || '').toUpperCase();
    const refund = await stripe<StripeRefund>(
      env,
      'POST',
      '/refunds',
      {
        payment_intent: pi,
        ...(live > 0 ? { amount: left } : {}),
        ...withFee(account),
        reason: 'requested_by_customer',
        metadata: {
          session: session.id,
          ...(orderId ? { order_id: orderId } : {}),
          why: undeliverable ? 'the gift could not be delivered' : seller ? 'the seller can no longer sell' : `billing country ${country} is prohibited`,
        },
      },
      { idempotencyKey: `blocked:${session.id}:${live}`, account },
    );
    await syncRefund(env, { ...refund, account });
    ({ done, live } = await sums());
  }
  await followGiveBack(env, pi);
  const back = total > 0 && done >= total;
  if (seller) return back ? 'unavailable_refunded' : 'unavailable_refund_pending';
  return back ? 'blocked_refunded' : 'blocked_refund_pending';
}

/** What a refund on a creator's account carries: the platform's fee goes back to the creator in proportion. */
const withFee = (account: string | null) => (account ? { refund_application_fee: true } : {});

/** Whether the seller can no longer sell what this Checkout is for, read from its order or, without one, from the
 *  Checkout Session's own metadata (the project, its owner, the buyer and the gift's recipient). A game, gift or build
 *  skill paid on the platform's own account (a Checkout opened before the Connect plan) is nobody's sale any more. */
async function sellerCannotSell(
  env: Env,
  session: any,
  row: { kind: string; user_id: string; beneficiary_id: string | null; owner_id: string | null; project_id: string | null; created_at: number } | null,
  kind: string,
  account: string | null,
): Promise<boolean> {
  if (!account && kind !== 'creator_fee' && kind !== 'license') return true;
  const m = session?.metadata || {};
  const projectId = row ? row.project_id : m.project_id ? String(m.project_id) : null;
  const order = row ?? {
    kind,
    user_id: String(m.user_id || ''),
    beneficiary_id: m.recipient_id ? String(m.recipient_id) : null,
    project_id: projectId,
    owner_id: projectId
      ? ((await env.DB.prepare('SELECT owner_id FROM projects WHERE id = ?').bind(projectId).first<{ owner_id: string }>())?.owner_id ?? null)
      : null,
    created_at: Number(session?.created) > 0 ? Number(session.created) * 1000 : now(),
  };
  return (
    (!!order.owner_id && (await sellerBarred(env, order.owner_id))) ||
    (!!order.project_id && (await takenDownSince(env, order.project_id, order.created_at))) ||
    (await orderUnavailable(env, order))
  );
}

async function orderUnavailable(
  env: Env,
  order: { kind: string; user_id: string; beneficiary_id: string | null; project_id: string | null },
): Promise<boolean> {
  if (order.project_id) {
    const p = await env.DB.prepare(
      'SELECT status, price_cents, open_implementation, skill_price_cents, copyright_hold, hidden_reason FROM projects WHERE id = ?',
    )
      .bind(order.project_id)
      .first<{
        status: string;
        price_cents: number;
        open_implementation: number;
        skill_price_cents: number;
        copyright_hold: string | null;
        hidden_reason: string | null;
      }>();
    if (!p || p.status !== 'live' || p.copyright_hold != null || saleStopped(p.hidden_reason, null)) return true;
    if (order.kind === 'skill' && (!p.open_implementation || !(p.skill_price_cents > 0))) return true;
    if ((order.kind === 'game' || order.kind === 'gift') && !(p.price_cents > 0)) return true;
  }
  if (order.kind === 'gift') {
    if (!order.beneficiary_id) return true;
    const why = await giftBlocker(env, order.user_id, order.beneficiary_id);
    if (why === 'inactive' || why === 'blocked' || why === 'self') return true;
  }
  return false;
}

export async function takenDownSince(env: Env, projectId: string, since: number): Promise<boolean> {
  return !!(await env.DB.prepare(
    "SELECT 1 FROM projects WHERE id = ? AND (status = 'removed' OR (takedown_category IS NOT NULL AND takedown_category != 'minor' AND takedown_at >= ?))",
  )
    .bind(projectId, since)
    .first());
}

export async function sellerBarred(env: Env, ownerId: string): Promise<boolean> {
  const r = await env.DB.prepare(
    'SELECT 1 FROM risk_cases WHERE creator_id = ? AND finding_level >= 4',
  )
    .bind(ownerId)
    .first();
  return !!r;
}

const giftEvent = (p: { id: string; slug: string; title: string }) => ({ id: p.id, slug: p.slug, title: p.title });

/**
 * Applies a paid Checkout Session, safely more than once. `account` is the Stripe account it was paid on, as Stripe said
 * (the event's account, or the account the session was read back from): null for the platform's own. A creator license is
 * only ever granted from the platform's account; a sale is recorded with the account it was paid to.
 */
export async function applySession(env: Env, session: any, account: string | null, replayPending = true): Promise<string> {
  const out = await recordSession(env, session, account);
  const pi = typeof session?.payment_intent === 'string' ? session.payment_intent : session?.payment_intent?.id || null;
  if (pi && ['game', 'gift', 'skill', 'creator_fee'].includes(out) && (await env.DB.prepare('SELECT 1 FROM stripe_refunds WHERE payment_intent = ?').bind(pi).first())) {
    if (out === 'creator_fee') {
      const pay = await env.DB.prepare(
        "SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'",
      )
        .bind(session.id)
        .first<{ id: string; user_id: string; status: string; amount_cents: number; currency: string | null }>();
      if (pay) {
        await followLicenseRefunds(
          env,
          pay,
          pi,
          session.amount_total || undefined,
          (lines) => moneyAlertMail(env, 'a failed license refund met another license', lines),
          session.currency,
        );
      }
    } else {
      await env.DB.prepare(
        'UPDATE stripe_refunds SET purchase_id = (SELECT id FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT id FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1) WHERE payment_intent = ?1 AND purchase_id IS NULL',
      )
        .bind(pi)
        .run();
      await settleStripeRefunds(env, pi);
      if (account) await returnRefundFees(env, pi, account);
    }
  }
  if (replayPending && pi && ['game', 'gift', 'skill', 'creator_fee'].includes(out)) {
    // only this payment's own waiting events (review 2026-12-19: any ten recent ones were read back from Stripe one by
    // one, and this payment's event could sit behind them); each is still read back from Stripe, since the inbox keeps
    // no payload
    const pendingEvs = (
      await env.DB.prepare(
        "SELECT id FROM stripe_events WHERE payment_intent = ? AND processed_at IS NULL AND failed_at IS NULL AND type IN ('charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed', 'charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated', 'radar.early_fraud_warning.created') AND received_at > ? ORDER BY received_at LIMIT 10",
      )
        .bind(pi, now() - 600_000)
        .all<{ id: string }>()
    ).results;
    for (const evRow of pendingEvs) {
      const ev = await stripe<any>(env, 'GET', `/events/${encodeURIComponent(evRow.id)}`, undefined, { account }).catch(() => null);
      if (ev && eventPaymentIntent(ev) === pi) await processStripeEvent(env, { ...ev, ...(account ? { account } : {}) }).catch(() => {});
    }
  }
  return out;
}

async function recordSession(env: Env, session: any, account: string | null): Promise<string> {
  if (!session || session.payment_status !== 'paid') {
    if (session?.status === 'complete' && session?.payment_status === 'unpaid') await holdForSlowSession(env, session);
    return 'unpaid';
  }
  const m = session.metadata || {};
  const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null;
  if (account) {
    // only a Checkout this platform opened on that account is one of its sales: the order says so
    const ours = m.order_id
      ? await env.DB.prepare('SELECT 1 FROM orders WHERE id = ? AND stripe_account = ?').bind(String(m.order_id), account).first()
      : null;
    if (!ours || m.kind === 'creator_fee') {
      console.error('a payment on a connected account matches no order here, left alone', session.id, account);
      return 'ignored';
    }
  }
  const blocked = await blockedRefund(env, session, pi, account);
  if (blocked) return blocked;
  if (m.kind === 'creator_fee' && m.user_id) {
    const plan = isPlan(m.plan) ? m.plan : 'lifetime';
    const terms = await orderTerms(env, session);
    const off =
      terms.amountMismatch &&
      !(await env.DB.prepare('SELECT 1 FROM payments WHERE provider_ref = ?').bind(session.id).first());
    if (off) {
      await moneyAlertMail(env, 'a license payment did not match its order', [
        `${terms.amountMismatch}.`,
        `The license was not granted; the payment ${pi || session.id} is being refunded in full.`,
      ]).catch(() => 0);
    }
    const r = off
      ? 'already_licensed'
      : await grantLicense(env, await getSettings(env), m.user_id, plan, 'stripe', session.id, session.amount_total || 0, false, {
          ...terms,
          paymentIntent: pi,
        });
    if (r === 'already_licensed') {
      const refund = pi ? await refundDuplicate(env, pi, session.id, null) : null;
      const id = 'pay_' + rid(16);
      const amount = session.amount_total || 0;
      const currency = String(session.currency || CURRENCY).toLowerCase();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at, currency, order_id, presentment_currency, presentment_amount, payment_intent) VALUES (?, ?, 'creator_fee', ?, 'stripe', ?, 'refunding', ?, ?, ?, ?, ?, ?, ?)",
        ).bind(
          id,
          m.user_id,
          amount,
          session.id,
          plan,
          now(),
          currency,
          terms.orderId || null,
          terms.presentment?.currency?.toLowerCase() || null,
          terms.presentment?.amount ?? null,
          pi,
        ),
        ...(terms.orderId && terms.buyerCountry
          ? [env.DB.prepare('UPDATE orders SET buyer_country = COALESCE(?, buyer_country) WHERE id = ?').bind(terms.buyerCountry, terms.orderId)]
          : []),
      ]);
      if (!pi) console.error('duplicate license payment without a payment intent, not refunded', session.id);
      if (refund?.id && pi) {
        const { newlyFailed } = await recordStripeRefund(env, {
          ...refund,
          payment_intent: pi,
          amount: refund.amount ?? amount,
          currency: refund.currency || currency,
        });
        if (newlyFailed) await refundFailedAlert(env);
        const pay = await env.DB.prepare(
          "SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'",
        )
          .bind(session.id)
          .first<{ id: string; user_id: string; status: string; amount_cents: number; currency: string | null }>();
        if (pay) await followLicenseRefunds(env, pay, pi);
      }
      return 'duplicate_refunded';
    }
    return 'creator_fee';
  }
  if (m.kind === 'game' && m.user_id && m.project_id) {
    const p = await getProject(env, m.project_id);
    if (!p) return 'missing_project';
    const sale = {
      userId: m.user_id,
      projectId: p.id,
      ownerId: p.owner_id,
      title: p.title,
      priceCents: session.amount_total || p.price_cents,
      provider: 'stripe' as const,
      providerRef: session.id,
      paymentIntent: pi,
      stripeAccount: account,
      ...(await orderTerms(env, session)),
    };
    try {
      await recordPurchase(env, await getSettings(env), { openImplementation: freeSkillShared(p), ...sale });
    } catch (e) {
      if (!/UNIQUE/i.test(String((e as Error).message))) throw e;
      if (await env.DB.prepare('SELECT 1 FROM purchases WHERE provider_ref = ?').bind(session.id).first()) return 'game';
      await releasePromoHold(env.DB, sale.orderId, session.id);
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id, account) : null;
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, refunded_at, duplicate, currency, order_id, buyer_country) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, ?, 'refunded', ?, ?, 1, ?, ?, ?)",
        ).bind('pur_' + rid(20), m.user_id, p.id, p.owner_id, sale.priceCents, session.id, pi, account, now(), doneAt, sale.currency, sale.orderId, sale.buyerCountry),
        ...(sale.orderId && sale.buyerCountry
          ? [env.DB.prepare('UPDATE orders SET buyer_country = COALESCE(?, buyer_country) WHERE id = ?').bind(sale.buyerCountry, sale.orderId)]
          : []),
      ]);
      return 'duplicate_refunded';
    }
    if (m.coupon_id) await countDiscountUse(env.DB, m.coupon_id, m.user_id, session.id);
    return 'game';
  }
  if (m.kind === 'gift' && m.user_id && m.recipient_id && m.project_id) {
    const p = await getProject(env, m.project_id);
    if (!p) return 'missing_project';
    const sale = {
      userId: m.recipient_id,
      projectId: p.id,
      ownerId: p.owner_id,
      title: p.title,
      priceCents: session.amount_total || p.price_cents,
      provider: 'stripe' as const,
      providerRef: session.id,
      paymentIntent: pi,
      stripeAccount: account,
      giftedBy: m.user_id,
      ...(await orderTerms(env, session)),
    };
    if (m.recipient_id === p.owner_id) {
      if (await env.DB.prepare('SELECT 1 FROM purchases WHERE provider_ref = ?').bind(session.id).first()) return 'gift';
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id, account) : null;
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, refunded_at, duplicate, gifted_by, currency, order_id, buyer_country) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, ?, 'refunded', ?, ?, 1, ?, ?, ?, ?)",
        ).bind(
          'pur_' + rid(20),
          m.recipient_id,
          p.id,
          p.owner_id,
          sale.priceCents,
          session.id,
          pi,
          account,
          now(),
          doneAt,
          m.user_id,
          sale.currency,
          sale.orderId,
          sale.buyerCountry,
        ),
        ...(sale.orderId && sale.buyerCountry
          ? [env.DB.prepare('UPDATE orders SET buyer_country = COALESCE(?, buyer_country) WHERE id = ?').bind(sale.buyerCountry, sale.orderId)]
          : []),
      ]);
      return 'duplicate_refunded';
    }
    try {
      await recordPurchase(env, await getSettings(env), { openImplementation: freeSkillShared(p), ...sale });
    } catch (e) {
      // the gift cannot be delivered (the recipient left or blocked the giver, the game went off sale): the payment is
      // given back in full instead of the event failing and the money being kept (review 2026-12-19)
      if ((e as AppError)?.code === 'gift_delivery_ineligible' && pi) {
        const back = await blockedRefund(env, session, pi, account, true);
        if (back) return back;
      }
      if (!/UNIQUE/i.test(String((e as Error).message))) throw e;
      if (await env.DB.prepare('SELECT 1 FROM purchases WHERE provider_ref = ?').bind(session.id).first()) return 'gift';
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id, account) : null;
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, refunded_at, duplicate, gifted_by, currency, order_id, buyer_country) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, ?, 'refunded', ?, ?, 1, ?, ?, ?, ?)",
        ).bind(
          'pur_' + rid(20),
          m.recipient_id,
          p.id,
          p.owner_id,
          sale.priceCents,
          session.id,
          pi,
          account,
          now(),
          doneAt,
          m.user_id,
          sale.currency,
          sale.orderId,
          sale.buyerCountry,
        ),
        ...(sale.orderId && sale.buyerCountry
          ? [env.DB.prepare('UPDATE orders SET buyer_country = COALESCE(?, buyer_country) WHERE id = ?').bind(sale.buyerCountry, sale.orderId)]
          : []),
      ]);
      return 'duplicate_refunded';
    }
    const row = await env.DB.prepare('SELECT id, status FROM purchases WHERE provider_ref = ?')
      .bind(session.id)
      .first<{ id: string; status: string }>();
    if (
      row &&
      (await giftDelivered(env, {
        purchaseId: row.id,
        giver: m.user_id,
        recipient: m.recipient_id,
        project: p,
        requestId: m.request_id || null,
      }))
    ) {
      const [giver, recipient] = await Promise.all(
        [m.user_id, m.recipient_id].map((id) =>
          env.DB.prepare('SELECT id, name FROM users WHERE id = ?').bind(id).first<{ id: string; name: string }>(),
        ),
      );
      const game = giftEvent(p);
      await Promise.all([
        pushTo(env, m.recipient_id, { kind: 'gift_received', from: giver ? { id: giver.id, name: giver.name } : null, game }),
        pushTo(env, m.user_id, { kind: 'gift_sent', by: recipient ? { id: recipient.id, name: recipient.name } : null, game, mine: true }),
      ]);
    }
    return 'gift';
  }
  if (m.kind === 'skill' && m.user_id && m.project_id) {
    const p = await getProject(env, m.project_id);
    if (!p) return 'missing_project';
    const sale = {
      userId: m.user_id,
      projectId: p.id,
      ownerId: p.owner_id,
      title: p.title,
      priceCents: session.amount_total || p.skill_price_cents,
      provider: 'stripe' as const,
      providerRef: session.id,
      paymentIntent: pi,
      stripeAccount: account,
      item: 'skill' as const,
      ...(await orderTerms(env, session)),
    };
    try {
      await recordPurchase(env, await getSettings(env), sale);
    } catch (e) {
      if (!/UNIQUE/i.test(String((e as Error).message))) throw e;
      if (await env.DB.prepare('SELECT 1 FROM skill_purchases WHERE provider_ref = ?').bind(session.id).first()) return 'skill';
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id, account) : null;
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, refunded_at, currency, order_id, buyer_country) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, ?, 'refunded', ?, ?, ?, ?, ?)",
        ).bind('spur_' + rid(20), m.user_id, p.id, p.owner_id, sale.priceCents, session.id, pi, account, now(), doneAt, sale.currency, sale.orderId, sale.buyerCountry),
        ...(sale.orderId && sale.buyerCountry
          ? [env.DB.prepare('UPDATE orders SET buyer_country = COALESCE(?, buyer_country) WHERE id = ?').bind(sale.buyerCountry, sale.orderId)]
          : []),
      ]);
      return 'duplicate_refunded';
    }
    return 'skill';
  }
  return 'ignored';
}

/** The payment an event is about, from its own payload: the object's payment_intent (disputes, early fraud warnings,
 *  charges, refunds, Checkout Sessions), a charge's expanded payment_intent, or the PaymentIntent itself. */
export function eventPaymentIntent(event: any): string | null {
  const o = event?.data?.object;
  const id = (x: any): string | null => (typeof x === 'string' ? x : typeof x?.id === 'string' ? x.id : null);
  const pi = id(o?.payment_intent) || id(o?.charge?.payment_intent) || (o?.object === 'payment_intent' ? id(o) : null);
  return pi ? pi.slice(0, 80) : null;
}

export async function inboxStripeEvent(env: Env, event: any): Promise<boolean> {
  const id = String(event?.id || '');
  if (!id) return true;
  await env.DB.prepare('INSERT OR IGNORE INTO stripe_events (id, type, received_at, payment_intent, stripe_account) VALUES (?, ?, ?, ?, ?)')
    .bind(id, String(event.type || '').slice(0, 80), now(), eventPaymentIntent(event), isAccountId(event.account) ? event.account : null)
    .run();
  return !(await env.DB.prepare('SELECT 1 FROM stripe_events WHERE id = ? AND processed_at IS NOT NULL').bind(id).first());
}

export async function processStripeEvent(env: Env, event: any): Promise<void> {
  const id = String(event?.id || '');
  try {
    await handleStripeEvent(env, event);
  } catch (e) {
    const count = (e as AppError)?.code === 'stripe_unknown' ? 0 : 1;
    if (id) {
      await env.DB.prepare('UPDATE stripe_events SET attempts = attempts + ?, error = ? WHERE id = ?')
        .bind(count, String((e as Error).message).slice(0, 300), id)
        .run()
        .catch(() => {});
    }
    throw e;
  }
  if (id) {
    await env.DB.prepare('UPDATE stripe_events SET processed_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?')
      .bind(now(), id)
      .run();
  }
}

export const retryStripeEvents = (env: Env, max = 10): Promise<number> => retryInbox(env, processStripeEvent, max);

async function handleStripeEvent(env: Env, event: any): Promise<void> {
  const o = event.data?.object;
  // a creator's sale happened on their connected account, which the event names; a creator license on the platform's own
  const account: string | null = isAccountId(event.account) ? event.account : null;
  const piOf = (x: any): string | null => (typeof x === 'string' ? x : x?.id) || null;
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (event.type === 'checkout.session.completed' && o?.payment_status === 'unpaid') await holdForSlowSession(env, o);
    await applySession(env, o, account);
  } else if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
    const newStatus = event.type === 'checkout.session.expired' ? 'expired' : 'failed';
    const orderId = o?.metadata?.order_id ? String(o.metadata.order_id) : null;
    if (orderId) {
      await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ? AND status = 'open'").bind(newStatus, orderId).run();
    } else if (o?.id) {
      await env.DB.prepare("UPDATE orders SET status = ? WHERE session_id = ? AND status = 'open'").bind(newStatus, String(o.id)).run();
    }
    if (o?.metadata?.coupon_id && o?.metadata?.user_id) {
      await releaseHold(env.DB, o.metadata.coupon_id, o.metadata.user_id, o.id);
    }
    await releasePromoHold(env.DB, orderId, o?.id ? String(o.id) : null);
  } else if (event.type === 'charge.refunded' && o?.payment_intent) {
    const pi = piOf(o.payment_intent)!;
    await syncPayment(env, pi, account);
    const out = await syncStripeRefunds(
      env,
      pi,
      o.amount > 0 ? o.amount : undefined,
      typeof o.currency === 'string' ? o.currency : null,
      account,
    );
    if (account) await returnRefundFees(env, pi, account);
    else if (out === 'none') {
      await settleLicenseRefunds(
        env,
        pi,
        o.amount > 0 ? o.amount : undefined,
        typeof o.currency === 'string' ? o.currency : null,
      );
    }
    await followGiveBack(env, pi);
  } else if ((event.type === 'refund.created' || event.type === 'refund.updated' || event.type === 'refund.failed') && o?.object === 'refund') {
    await syncRefund(env, { ...o, account });
    const pi = piOf(o.payment_intent);
    if (pi) {
      if (account) await returnRefundFees(env, pi, account);
      else await settleLicenseRefunds(env, pi);
      await followGiveBack(env, pi);
    }
  } else if (
    /^charge\.dispute\.(created|updated|closed|funds_withdrawn|funds_reinstated)$/.test(String(event.type)) &&
    o?.payment_intent &&
    o?.id
  ) {
    const pi = piOf(o.payment_intent)!;
    await syncPayment(env, pi, account);
    await syncStripeRefunds(env, pi, undefined, undefined, account);
    const d = await stripe<StripeDispute>(env, 'GET', `/disputes/${encodeURIComponent(o.id)}`, undefined, { account });
    // the creator answers a dispute on their sale in their own Stripe dashboard; when it is lost, the platform gives its
    // fee on the lost part back, which Stripe does not do by itself
    const r = await applyDispute(env, { ...d, payment_intent: pi }, account ? (lost: LostDispute) => returnDisputeFee(env, d, lost, account) : undefined);
    const waiting = d.status === 'needs_response' || d.status === 'warning_needs_response';
    if (waiting && (r === 'opened' || r === 'open')) {
      const told = `mail:dispute:${d.id}:${d.status}`;
      if (await claimMark(env, told, 400 * 86400)) {
        const sent = await saleDisputeMail(env, pi, d).catch(() => false);
        if (!sent) await releaseMark(env, told).catch(() => {});
      }
    } else if (d.status === 'needs_response' && r === 'none' && !account) {
      const alertKey = `alert:dispute:${d.id}`;
      const lic = await env.DB.prepare(
        "SELECT id, user_id, amount_cents, currency FROM payments WHERE kind = 'creator_fee' AND payment_intent = ? LIMIT 1",
      )
        .bind(pi)
        .first<{ id: string; user_id: string; amount_cents: number; currency: string }>();
      if (lic && (await claimMark(env, alertKey, 30 * 86400))) {
        const due = d.evidence_details?.due_by
          ? new Date(d.evidence_details.due_by * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
          : 'unknown';
        const amt = d.amount != null ? money(d.amount, d.currency || CURRENCY) : 'unknown amount';
        await moneyAlertMail(env, `Stripe dispute on creator license: ${d.id}`, [
          `Dispute ${d.id} on creator license payment ${lic.id} of account ${lic.user_id} (${pi}): ${amt} (order ${money(lic.amount_cents, lic.currency || CURRENCY)}), reason: ${d.reason || 'unknown'}.`,
          `Evidence due by: ${due}. Decide whether to respond in the Stripe Dashboard.`,
        ]).catch(() => 0);
      }
    }
    if (r === 'none') {
      const known = await env.DB.prepare(
        "SELECT 1 FROM payments WHERE kind = 'creator_fee' AND payment_intent = ?1 UNION ALL SELECT 1 FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1",
      )
        .bind(pi)
        .first();
      if (!known) {
        const evAt = Number(event?.created || 0) * 1000;
        if (evAt > 0 && now() - evAt < 600_000) {
          throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_unknown');
        }
      }
      if (!account && (d.status === 'won' || d.status === 'warning_closed')) await restoreCreatorFee(env, pi);
      else if (!account && d.status === 'lost') await revokeCreatorFee(env, pi);
    }
  } else if (event.type === 'radar.early_fraud_warning.created' && o?.payment_intent) {
    const pi = piOf(o.payment_intent)!;
    await syncPayment(env, pi, account);
    if (await earlyFraudWarning(env, pi, String(o.id || 'efw'))) {
      // the creator decides: refunding now is usually cheaper than the chargeback that tends to follow
      const told = `mail:efw:${String(o.id || pi)}`;
      if (await claimMark(env, told, 400 * 86400)) {
        const sent = await saleDisputeMail(env, pi, null).catch(() => false);
        if (!sent) await releaseMark(env, told).catch(() => {});
      }
    } else {
      const lic = await env.DB.prepare(
        "SELECT id, user_id, amount_cents FROM payments WHERE payment_intent = ? AND kind = 'creator_fee' AND status = 'paid'",
      )
        .bind(pi)
        .first<{ id: string; user_id: string; amount_cents: number }>();
      if (lic) {
        const alertKey = `alert:efw:${String(o.id || pi)}`;
        if (await claimMark(env, alertKey, 30 * 86400)) {
          await moneyAlertMail(env, 'early fraud warning on a creator license', [
            `License payment ${lic.id} (${pi}) of account ${lic.user_id}, ${usd(lic.amount_cents)}: the card's bank reported it as fraud (${String(o.id || 'efw')}).`,
            'Decide whether to refund it and end the license before a dispute arrives.',
          ]).catch(() => 0);
        }
      } else {
        const known = await env.DB.prepare(
          "SELECT 1 FROM payments WHERE kind = 'creator_fee' AND payment_intent = ?1 UNION ALL SELECT 1 FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1",
        )
          .bind(pi)
          .first();
        if (!known) {
          const evAt = Number(event?.created || 0) * 1000;
          if (evAt > 0 && now() - evAt < 600_000) {
            throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_unknown');
          }
        }
      }
    }
  } else if (event.type === 'payment_intent.payment_failed' && o?.object === 'payment_intent') {
    const err = o.last_payment_error || {};
    await recordPaymentFailure(env, await getSettings(env), {
      eventId: String(event.id || `${o.id}:${o.created}`),
      paymentIntent: String(o.id),
      orderId: o.metadata?.order_id || null,
      card: err.payment_method?.card?.fingerprint || null,
      code: err.decline_code || err.code || null,
      at: (Number(event.created) || 0) * 1000 || undefined,
    });
  }
}

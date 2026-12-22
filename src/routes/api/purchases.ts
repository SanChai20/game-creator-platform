// Layer 3 HTTP Adapter: Licenses, Game Checkout, Confirm, Gifts, Refunds, Purchases & Purchase Help.
import { AppError, bad, forbidden, notFound, type Env } from '../../env';
import { rateLimit, requireUser, type Ctx } from '../../auth';
import { requireConfirmed } from '../../mfa';
import { accessFor, accessProject } from '../../collab';
import { can, type Action } from '../../collab-core';
import { logEvent } from '../../projects';
import { getSettings } from '../../settings';
import { freeSkillShared, owns } from '../../earnings';
import { currentLicense, grantLicense, isPlan, licenseView, offerOf, planName } from '../../license';
import { checkDeclaration, recordDeclaration } from '../../license-declaration';
import { atPaidFloor, saleOf } from '../../sales';
// @ts-ignore plain JS module
import { bundleDiscount } from '../../bundles.js';
// @ts-ignore plain JS module
import { CouponError, HOLD_MS as COUPON_HOLD_MS, checkDiscount, discounted } from '../../coupons.js';
import { askForGift, cancelGiftRequest, checkGift, declineGift, giftableFriends, giftOverview, giftsOn } from '../../gifts';
import { requestRefund, stripePay } from '../../refunds';
import {
  CASE_FILTERS,
  buyerCase,
  buyerResolve,
  buyerWrite,
  caseById,
  caseView,
  creatorCases,
  creatorRefund,
  creatorWrite,
  escalate,
  saveDraft,
  teamRefundRequest,
  type CaseFilter,
} from '../../purchase-help';
import { pushTo } from '../../social';
import { stripe, stripeReady } from '../../stripe';
import { playClock } from '../../clock-do';
import { pageMeta, parsePage } from '../../paging';
import { now } from '../../util';
import { liveGame } from '../../services/games';
import { applySession, checkout, getBuyerPurchasesPage } from '../../services/orders';
import { createRouter } from './shared';

const api = createRouter();

const couponErr = (e: unknown): never => {
  if (e instanceof CouponError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
const bundlePrice = (p: any, pct: number | null, floor: number) => {
  const s = saleOf(p), base = atPaidFloor(s ? s.price_cents : p.price_cents, p.price_cents, floor);
  return pct ? atPaidFloor(discounted(p.price_cents, pct, s ? s.price_cents : null), p.price_cents, floor) : base;
};
async function bundleSettled(env: Env) {
  return now() - Math.max(0, (await getSettings(env)).refund_window_hours) * 3600_000;
}
async function bundleOffer(db: D1Database, p: any, uid: string, settledBefore = Infinity, floor = 0) {
  const d = await bundleDiscount(db, p.id, uid, settledBefore);
  if (!d) return null;
  const price_cents = bundlePrice(p, d.percent_off, floor);
  const now_cents = bundlePrice(p, null, floor);
  return price_cents < now_cents ? { ...d, price_cents } : null;
}

// Creator licenses (src/license.ts)
api.get('/license', async (c) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  return c.json(licenseView(u, s, stripeReady(c.env)));
});

api.post('/billing/license', async (c) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  const b = await c.req.json<{ plan?: string; declaration?: unknown }>().catch(() => ({} as { plan?: string; declaration?: unknown }));
  if (!isPlan(b.plan)) throw bad('Choose a license: "term" or "lifetime".');
  const lic = await currentLicense(c.env, u.id);
  if (lic.active && !(lic.plan === 'term' && b.plan === 'lifetime')) {
    throw new AppError(409, 'You already have a valid creator license.', 'already');
  }
  // creator licenses are for individuals only: the buyer's declaration is checked and kept before any checkout
  const declaration = await recordDeclaration(c.env, u.id, b.plan, checkDeclaration(s, b.declaration));
  const o = offerOf(s, b.plan);
  if (o.cents === 0) {
    await grantLicense(c.env, s, u.id, o.plan, 'admin', `free:${o.plan}:${u.id}:${now()}`, 0);
    return c.json({ ok: true, granted: o.plan });
  }
  return checkout(c, u, `${s.brand_name} ${planName(o.plan, o.days)}`, o.cents, { kind: 'creator_fee', user_id: u.id, plan: o.plan, declaration_id: declaration }, '/license', {
    returnOrigin: c.get('sites')?.creator,
  });
});

// Paid game purchase
api.post('/games/:slug/buy', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  if (p.status !== 'live') throw new AppError(409, 'This game is offline.', 'offline');
  if (p.price_cents <= 0) throw bad('This game is free.');
  if (!(await getSettings(c.env)).paid_games_enabled) throw new AppError(409, 'This game is not for sale right now.', 'not_for_sale');
  if (u.id === p.owner_id) throw bad('This is your own game.');
  if (await owns(c.env, u.id, p.id)) throw new AppError(409, 'You already own this game.', 'already');

  const b = await c.req.json<{ coupon?: string }>().catch(() => ({} as { coupon?: string }));
  const cp = b.coupon
    ? await checkDiscount(c.env.DB, b.coupon, p, u.id, now(), false, { secret: c.env.SESSION_SECRET }).catch(couponErr)
    : null;
  const floor = (await getSettings(c.env)).min_paid_price_cents;
  const sale = saleOf(p);
  const base = atPaidFloor(sale ? sale.price_cents : p.price_cents, p.price_cents, floor);
  const withCode = cp ? atPaidFloor(discounted(p.price_cents, cp.percent_off, sale ? sale.price_cents : null), p.price_cents, floor) : base;
  const offer = await bundleOffer(c.env.DB, p, u.id, await bundleSettled(c.env), floor);
  const useBundle = !!offer && offer.price_cents < withCode;
  const amount = useBundle ? offer!.price_cents : withCode;
  const closeBy = Math.min(sale ? sale.ends_at : Infinity, cp && !useBundle ? now() + COUPON_HOLD_MS : Infinity);
  const unhold = () =>
    cp ? c.env.DB.prepare('DELETE FROM coupon_holds WHERE coupon_id = ? AND user_id = ? AND session_id IS NULL').bind(cp.id, u.id).run().catch(() => {}) : null;
  let heldInSlot = false;
  const onSlot =
    cp && !useBundle
      ? async () => {
          await checkDiscount(c.env.DB, b.coupon, p, u.id, now(), true, { secret: c.env.SESSION_SECRET }).catch(couponErr);
          heldInSlot = true;
        }
      : undefined;
  try {
    return await checkout(
      c,
      u,
      p.title,
      amount,
      {
        kind: 'game',
        user_id: u.id,
        project_id: p.id,
        ...(sale ? { sale_regular_cents: String(sale.regular_cents), sale_ends_at: String(sale.ends_at) } : {}),
        ...(cp && !useBundle ? { coupon_id: cp.id } : {}),
        ...(useBundle ? { bundle_id: offer!.bundle_id } : {}),
      },
      `/g/${p.slug}`,
      {
        open: freeSkillShared(p),
        listCents: p.price_cents,
        owner: p.owner_id,
        digitalGoods: true,
        closeBy: Number.isFinite(closeBy) ? closeBy : undefined,
        onSlot,
      },
    );
  } catch (e) {
    if (heldInSlot && (e as AppError)?.code !== 'checkout_opening') await unhold();
    throw e;
  }
});

// Checkout confirmation after return from payment provider
api.post('/billing/confirm', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ session_id?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'billingconfirm:' + u.id, 60, 3600);
  if (!/^cs_[A-Za-z0-9_]+$/.test(String(b.session_id || ''))) throw bad('Bad session id.');
  // the session is read back from the account it was opened on: the creator's for a sale, ours for a creator license
  const row = await c.env.DB.prepare('SELECT user_id, stripe_account FROM checkout_sessions WHERE id = ?').bind(b.session_id).first<{ user_id: string; stripe_account: string | null }>();
  if (!row || row.user_id !== u.id) throw forbidden();
  const session = await stripe(c.env, 'GET', `/checkout/sessions/${b.session_id}`, undefined, { account: row.stripe_account });
  if (session.client_reference_id !== u.id) throw forbidden();
  return c.json({ result: await applySession(c.env, session, row.stripe_account) });
});

// Gifts between friends (src/gifts.ts)
const playerId = (v: unknown) => {
  const id = String(v || '');
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) throw bad('Choose a friend.');
  return id;
};
const giftEvent = (p: { id: string; slug: string; title: string }) => ({ id: p.id, slug: p.slug, title: p.title });

api.post('/games/:slug/gift', async (c) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  const p = await liveGame(c, c.req.param('slug'));
  const b = await c.req.json<{ to?: string; request?: string }>().catch(() => ({} as { to?: string; request?: string }));
  const to = playerId(b.to);
  await rateLimit(c.env, 'gift:' + u.id, 20, 3600);
  await checkGift(c.env, s, u.id, to, p);
  const friend = (await c.env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(to).first<{ name: string }>())!.name;
  const sale = saleOf(p);
  const amount = sale ? sale.price_cents : p.price_cents;
  const request = typeof b.request === 'string' && /^gfr_[A-Za-z0-9]+$/.test(b.request) ? b.request : undefined;
  return checkout(
    c,
    u,
    `Gift: ${p.title} for ${friend}`.slice(0, 250),
    amount,
    {
      kind: 'gift',
      user_id: u.id,
      recipient_id: to,
      project_id: p.id,
      ...(request ? { request_id: request } : {}),
      ...(sale ? { sale_regular_cents: String(sale.regular_cents), sale_ends_at: String(sale.ends_at) } : {}),
    },
    `/g/${p.slug}?gift=1`,
    {
      open: freeSkillShared(p),
      listCents: p.price_cents,
      owner: p.owner_id,
      beneficiary: to,
      digitalGoods: true,
      closeBy: sale ? sale.ends_at : undefined,
      giftFor: friend.slice(0, 60),
    },
  );
});

api.post('/games/:slug/gift-request', async (c) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  const p = await liveGame(c, c.req.param('slug'));
  const b = await c.req.json<{ to?: string; note?: string }>().catch(() => ({} as { to?: string; note?: string }));
  const to = playerId(b.to);
  await rateLimit(c.env, 'giftreq:' + u.id, 30, 86400);
  const r = await askForGift(c.env, s, u.id, to, p, b.note);
  if (r.created) await pushTo(c.env, to, { kind: 'gift_request', from: { id: u.id, name: u.name }, game: giftEvent(p), request: r.request.id });
  return c.json({ ok: true, request: r.request.id, already: !r.created });
});

api.get('/games/:slug/gift-friends', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  c.header('cache-control', 'private, no-store');
  return c.json({ friends: await giftableFriends(c.env, u.id, p) });
});

api.get('/me/gifts', async (c) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  const q = (k: string) => c.req.query(k);
  const paged = ['incoming_page', 'outgoing_page', 'received_page', 'sent_page', 'per_page'].some((k) => q(k) != null && q(k) !== '');
  if (!paged) return c.json({ enabled: giftsOn(s), ...(await giftOverview(c.env, u.id)) });
  const rawPer = Math.floor(Number(q('per_page') || 10));
  const per = Number.isFinite(rawPer) ? Math.max(1, Math.min(100, rawPer)) : 10;
  const sec = (k: string) => {
    const p = Math.floor(Number(q(k) || 1));
    const page = Number.isFinite(p) ? Math.max(1, Math.min(10_000, p)) : 1;
    return { limit: per, offset: (page - 1) * per };
  };
  return c.json({
    enabled: giftsOn(s),
    per_page: per,
    ...(await giftOverview(c.env, u.id, now(), {
      incoming: sec('incoming_page'),
      outgoing: sec('outgoing_page'),
      received: sec('received_page'),
      sent: sec('sent_page'),
    })),
  });
});

api.post('/me/gifts/requests/:id/decline', async (c) => {
  const u = requireUser(c);
  const r = await declineGift(c.env, u.id, c.req.param('id'));
  const p = await c.env.DB.prepare('SELECT id, slug, title FROM projects WHERE id = ?').bind(r.project_id).first<{ id: string; slug: string; title: string }>();
  await pushTo(c.env, r.from_id, { kind: 'gift_declined', by: { id: u.id, name: u.name }, game: p ? giftEvent(p) : null, request: r.id });
  return c.json({ ok: true });
});

api.delete('/me/gifts/requests/:id', async (c) => {
  const u = requireUser(c);
  const r = await cancelGiftRequest(c.env, u.id, c.req.param('id'));
  await pushTo(c.env, r.to_id, { kind: 'counts' });
  return c.json({ ok: true });
});

// Refunds & purchase history
async function buyerRefund(c: Ctx, purchaseId: string | null, projectId: string | null) {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  await rateLimit(c.env, 'refund:' + u.id, 5, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  if (s.play_clock_do && c.env.PLAY_CLOCK) await playClock(c.env, u.id).flush();
  let id = purchaseId;
  if (!id) {
    const x = await c.env.DB.prepare("SELECT id FROM purchases WHERE user_id = ? AND project_id = ? AND status = 'paid' ORDER BY created_at DESC LIMIT 1")
      .bind(u.id, projectId)
      .first<{ id: string }>();
    if (!x) throw new AppError(409, 'You have no purchase of this game to refund.', 'not_refundable');
    id = x.id;
  }
  const r = await requestRefund(c.env, s, u.id, id, String(b.note || ''), stripePay(c.env), c.get('origin'));
  return c.json({ ok: true, status: r.status, id: r.id, review: r.review_reason, timeline: '5-10 business days' });
}

api.post('/games/:slug/refund', async (c) => {
  const p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('That game is not available.');
  return buyerRefund(c, null, p.id);
});

api.post('/me/purchases/:id/refund', (c) => buyerRefund(c, c.req.param('id'), null));

api.get('/me/purchases', async (c) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  const q = (k: string) => c.req.query(k);
  const paged = ['page', 'per_page', 'limit', 'offset'].some((k) => q(k) != null && q(k) !== '');
  const pg = paged ? parsePage(q, 20, 100) : null;
  return c.json(
    await getBuyerPurchasesPage(c.env, s, u.id, c.get('origin'), {
      paged,
      limit: pg?.limit,
      offset: pg?.offset,
      status: q('status'),
    }),
  );
});

// Purchase help (src/purchase-help.ts)
api.get('/me/purchases/:id/help', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  const k = await buyerCase(c.env, u.id, c.req.param('id'));
  return c.json({ case: k ? await caseView(c.env, k, 'buyer') : null });
});

api.post('/me/purchases/:id/help', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'pchelp:' + u.id, 20, 3600);
  const b = await c.req.json<{ body?: string; topic?: string }>().catch(() => ({} as any));
  const k = await buyerWrite(c.env, u.id, c.req.param('id'), b, c.get('origin'));
  return c.json({ case: await caseView(c.env, k, 'buyer') });
});

api.post('/me/purchase-help/:id/escalate', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'pchelpesc:' + u.id, 10, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as any));
  return c.json({ case: await caseView(c.env, await escalate(c.env, u.id, c.req.param('id'), b.note, c.get('origin')), 'buyer') });
});

api.post('/me/purchase-help/:id/resolve', async (c) => {
  const u = requireUser(c);
  return c.json({ case: await caseView(c.env, await buyerResolve(c.env, u.id, c.req.param('id')), 'buyer') });
});

api.get('/console/purchase-help', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const f = c.req.query('filter') as CaseFilter | undefined;
  const filter = f && CASE_FILTERS.includes(f) ? f : null;
  const pid = c.req.query('project');
  const proj = pid ? await accessProject(c.env, u, String(pid), 'buyers_read') : null;
  const [r, s] = await Promise.all([
    creatorCases(c.env, proj ? proj.p.owner_id : u.id, { limit: pg.limit, offset: pg.offset, filter, project: proj?.p.id }),
    getSettings(c.env),
  ]);
  return c.json({
    cases: r.cases,
    waiting: r.waiting,
    counts: r.counts,
    all: r.all,
    escalate_hours: s.purchase_help_escalate_hours,
    ...pageMeta(r.total, pg.page, pg.per_page),
    ...(proj ? { you: { reply: can(proj.access, 'buyers_reply'), refund: can(proj.access, 'refund') } } : {}),
  });
});

async function caseFor(c: Ctx, need: Action) {
  const u = requireUser(c);
  const k = await caseById(c.env, c.req.param('id') || '');
  const access = k ? await accessFor(c.env, u, { id: k.project_id, owner_id: k.owner_id }) : null;
  if (!k || !access) throw notFound('No such conversation.');
  if (!can(access, need)) await accessProject(c.env, u, k.project_id, need);
  return { u, k, access, you: { reply: can(access, 'buyers_reply'), refund: can(access, 'refund') } };
}

api.get('/console/purchase-help/:id', async (c) => {
  const { k, you } = await caseFor(c, 'buyers_read');
  c.header('cache-control', 'private, no-store');
  return c.json({ case: await caseView(c.env, k, 'creator'), you });
});

api.post('/console/purchase-help/:id/reply', async (c) => {
  const { u, k, you } = await caseFor(c, 'buyers_reply');
  await rateLimit(c.env, 'pchelp:' + u.id, 60, 3600);
  const b = await c.req.json<{ body?: string }>().catch(() => ({} as any));
  return c.json({ case: await caseView(c.env, await creatorWrite(c.env, k.owner_id, k.id, b, c.get('origin'), u.id), 'creator'), you });
});

api.put('/console/purchase-help/:id/draft', async (c) => {
  const { u, k, you } = await caseFor(c, 'buyers_reply');
  await rateLimit(c.env, 'pchelpdraft:' + u.id, 120, 3600);
  const b = await c.req.json<{ body?: string }>().catch(() => ({} as any));
  return c.json({ case: await caseView(c.env, await saveDraft(c.env, k.owner_id, k.id, { body: b.body }, 'assistant'), 'creator'), you });
});

api.delete('/console/purchase-help/:id/draft', async (c) => {
  const { k, you } = await caseFor(c, 'buyers_reply');
  return c.json({ case: await caseView(c.env, await saveDraft(c.env, k.owner_id, k.id, { body: '' }, 'assistant'), 'creator'), you });
});

api.post('/console/purchase-help/:id/refund', async (c) => {
  const { u, k, you } = await caseFor(c, 'refund');
  await requireConfirmed(c);
  await rateLimit(c.env, 'pchelpref:' + u.id, 20, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as any));
  const out = await creatorRefund(c.env, await getSettings(c.env), k.owner_id, k.id, b.note, stripePay(c.env), c.get('origin'), u.id);
  if (u.id !== k.owner_id) {
    await logEvent(c.env, k.project_id, 'refund', `Refund sent from a buyer conversation by team member ${u.name || u.id}`, null, 'console').catch(() => {});
  }
  return c.json({ case: await caseView(c.env, out, 'creator'), you });
});

api.post('/console/purchase-help/:id/refund-request', async (c) => {
  const { u, k, you } = await caseFor(c, 'buyers_reply');
  await rateLimit(c.env, 'pchelpreq:' + u.id, 30, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as any));
  const out = await teamRefundRequest(c.env, k.owner_id, k.id, u.id, b.note);
  await logEvent(c.env, k.project_id, 'refund_request', `Refund requested by ${u.name || u.id}`, null, 'console').catch(() => {});
  return c.json({ case: await caseView(c.env, out, 'creator'), you });
});

export { api as purchaseRoutes };

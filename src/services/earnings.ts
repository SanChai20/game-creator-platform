// Layer 2 Creator Earnings, Revenue, Payouts & CSV Export Domain Service.
import type { Env, Project, User } from '../env';
import { getSettings } from '../settings';
import { stripeReady } from '../stripe';
import {
  CURRENCY,
  NO_PAYOUT_COUNTRIES,
  OPEN_PAYOUT_STATUSES,
  PAYOUT_CURRENCIES,
  TAKEDOWN_REFUND_DAYS,
  canRequestWithdrawal,
  commissionChangeAt,
  formatSaleBreakdown,
  holdMs,
  isPayoutCountryOpen,
  openPayoutCurrencies,
  orderStatusKey,
  ratesAt,
  taxFormFor,
} from '../contracts/commerce';
import { freeSkillShared, sellerBlock, splitSale, splitSkillSale } from '../earnings';
import { creatorCheck, checkView, identityReady } from '../identity';
import { money } from '../money';
import { payoutView } from '../payouts';
import { WINNER_STEPS } from '../prize-payee';
import { ownerLedger, projectEntries, projectFigures } from '../project-ledger';
import { creatorRiskStatus } from '../risk';
import { creatorPenaltyView } from '../risk-penalty';
import { openSafetyCheck } from '../safety';
import { skillSalesOf } from '../skills';
import { now, parseJson } from '../util';
import { pubUser } from './users';

export const ORDERS_SQL = `SELECT * FROM (
    SELECT x.id, 'game' AS item, p.id AS project_id, p.title, p.slug, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.status, x.created_at, x.refunded_at, x.dispute_open_at, x.dispute_ref, (x.gifted_by IS NOT NULL) AS gift, x.duplicate,
      (x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%') AS checking,
      COALESCE((SELECT q.stripe_refund_status FROM refund_requests q WHERE q.purchase_id = x.id), CASE WHEN x.duplicate = 1 THEN (SELECT r.status FROM stripe_refunds r WHERE r.payment_intent = x.payment_intent ORDER BY r.updated_at DESC LIMIT 1) END) AS refund_status
    FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ?1 AND x.provider = 'stripe' AND (?4 IS NULL OR x.project_id = ?4)
    UNION ALL
    SELECT x.id, 'skill' AS item, p.id AS project_id, p.title, p.slug, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.status, x.created_at, x.refunded_at, x.dispute_open_at, x.dispute_ref, 0 AS gift, 0 AS duplicate,
      (x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%') AS checking, NULL AS refund_status
    FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ?1 AND x.provider = 'stripe' AND x.fee_cents + x.net_cents > 0 AND (?4 IS NULL OR x.project_id = ?4)
  ) ORDER BY created_at DESC, id DESC LIMIT ?2 OFFSET ?3`;

export const ORDERS_COUNT = `SELECT (SELECT COUNT(*) FROM purchases WHERE owner_id = ?1 AND provider = 'stripe' AND (?2 IS NULL OR project_id = ?2))
  + (SELECT COUNT(*) FROM skill_purchases WHERE owner_id = ?1 AND provider = 'stripe' AND fee_cents + net_cents > 0 AND (?2 IS NULL OR project_id = ?2)) AS n`;

const ORDERS_CURSOR_SQL = `SELECT * FROM (
    SELECT x.id, 'game' AS item, p.id AS project_id, p.title, p.slug, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.status, x.created_at, x.refunded_at, x.dispute_open_at, x.dispute_ref, (x.gifted_by IS NOT NULL) AS gift, x.duplicate,
      (x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%') AS checking,
      COALESCE((SELECT q.stripe_refund_status FROM refund_requests q WHERE q.purchase_id = x.id), CASE WHEN x.duplicate = 1 THEN (SELECT r.status FROM stripe_refunds r WHERE r.payment_intent = x.payment_intent ORDER BY r.updated_at DESC LIMIT 1) END) AS refund_status
    FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ?1 AND x.provider = 'stripe' AND (?2 IS NULL OR x.project_id = ?2)
    UNION ALL
    SELECT x.id, 'skill' AS item, p.id AS project_id, p.title, p.slug, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.status, x.created_at, x.refunded_at, x.dispute_open_at, x.dispute_ref, 0 AS gift, 0 AS duplicate,
      (x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%') AS checking, NULL AS refund_status
    FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ?1 AND x.provider = 'stripe' AND x.fee_cents + x.net_cents > 0 AND (?2 IS NULL OR x.project_id = ?2)
  )
  WHERE (?3 IS NULL OR created_at < ?3 OR (created_at = ?3 AND id < ?4))
  ORDER BY created_at DESC, id DESC LIMIT 500`;

export function enrichOrderRow<T extends Record<string, any>>(o: T) {
  return {
    ...o,
    status_key: orderStatusKey({ status: String(o.status || ''), refund_status: o.refund_status, duplicate: o.duplicate }),
    breakdown: formatSaleBreakdown({
      price_cents: Number(o.price_cents) || 0,
      fee_cents: Number(o.fee_cents) || 0,
      net_cents: Number(o.net_cents) || 0,
      tax_cents: o.tax_cents != null ? Number(o.tax_cents) : 0,
      status: String(o.status || ''),
      currency: o.currency,
    }),
  };
}

/**
 * Escapes a single CSV cell and prevents spreadsheet formula injection:
 * cells starting with =, +, -, @, \t, or \r are prefixed with `'`, wrapped in double quotes, with internal `"` doubled.
 */
export function escapeCsvCell(value: unknown): string {
  let s = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

const csvRow = (cells: unknown[]): string => cells.map(escapeCsvCell).join(',') + '\r\n';

const formatMajorUnits = (minor: unknown): string => ((Number(minor) || 0) / 100).toFixed(2);

/** Streams creator orders as UTF-8 CSV using LIMIT 500 keyset cursor pagination. */
export function streamOrdersCsv(env: Env, ownerId: string, projectId: string | null): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let cursorAt: number | null = null;
  let cursorId: string | null = null;
  let headerSent = false;
  let done = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (done) {
        controller.close();
        return;
      }
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(
          enc.encode(
            '\uFEFF' +
              csvRow([
                'order_id',
                'project_id',
                'title',
                'item',
                'gift',
                'status',
                'currency',
                'price',
                'platform_fee',
                'to_you',
                'created_at',
                'refunded_at',
              ]),
          ),
        );
      }
      const res = await env.DB.prepare(ORDERS_CURSOR_SQL)
        .bind(ownerId, projectId, cursorAt, cursorId)
        .all<Record<string, any>>();
      const rows = res.results;
      if (!rows.length) {
        done = true;
        controller.close();
        return;
      }
      let chunk = '';
      for (const o of rows) {
        const st = orderStatusKey({ status: String(o.status || ''), refund_status: o.refund_status, duplicate: o.duplicate });
        chunk += csvRow([
          o.id,
          o.project_id,
          o.title,
          o.item,
          o.gift ? 'yes' : 'no',
          st,
          String(o.currency || CURRENCY).toUpperCase(),
          formatMajorUnits(o.price_cents),
          formatMajorUnits(o.fee_cents),
          formatMajorUnits(o.net_cents),
          o.created_at ? new Date(Number(o.created_at)).toISOString() : '',
          o.refunded_at ? new Date(Number(o.refunded_at)).toISOString() : '',
        ]);
      }
      controller.enqueue(enc.encode(chunk));
      const last = rows[rows.length - 1];
      cursorAt = Number(last.created_at);
      cursorId = String(last.id);
      if (rows.length < 500) {
        done = true;
        controller.close();
      }
    },
  });
}

export async function listUserPromos(db: D1Database, userId: string) {
  const rows = (
    await db
      .prepare(
        `SELECT pr.id, pr.project_id, p.slug AS project_slug, p.title AS project_title,
                pr.award_id, pr.kind, pr.status, pr.value_int, pr.cap_pence, pr.spent_pence,
                pr.activate_by, pr.duration_days, pr.starts_at, pr.ends_at, pr.revoked_at
         FROM project_promos pr
         JOIN projects p ON p.id = pr.project_id
         WHERE p.owner_id = ?
         ORDER BY CASE pr.status WHEN 'pending_activation' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, COALESCE(pr.ends_at, pr.activate_by, 0) DESC, pr.id DESC
         LIMIT 100`,
      )
      .bind(userId)
      .all<Record<string, any>>()
  ).results;
  return rows.map((r) => ({
    id: r.id,
    project_id: r.project_id,
    project_slug: r.project_slug,
    project_title: r.project_title,
    award_id: r.award_id ?? null,
    kind: r.kind,
    status: r.status,
    value_int: Number(r.value_int) || 0,
    cap_pence: Number(r.cap_pence) || 0,
    spent_pence: Number(r.spent_pence) || 0,
    activate_by: r.activate_by ?? null,
    duration_days: r.duration_days ?? null,
    starts_at: r.starts_at ?? null,
    ends_at: r.ends_at ?? null,
    revoked_at: r.revoked_at ?? null,
  }));
}

export async function listUserAwards(db: D1Database, userId: string, lang: string | null) {
  const rows = (
    await db
      .prepare(
        `SELECT a.id, a.jam_id, j.slug AS jam_slug, j.title AS jam_title, a.prize_id,
                pr.slot_key, pr.track, pr.label_i18n, a.project_id,
                p.slug AS project_slug, p.title AS project_title,
                a.recipient_role, a.rank, a.kind, a.amount_pence, a.config_json,
                a.status, a.claim_due_at, a.claimed_at, a.fulfilled_at,
                a.revoked_at, a.revoked_reason, a.created_at, a.updated_at, a.check_reason, a.pay_ready_at,
                y.status AS pay_status, y.paid_at, y.currency AS pay_currency, y.withheld_amount, y.sent_currency, y.sent_amount, y.external_ref
         FROM jam_awards a
         JOIN jams j ON j.id = a.jam_id
         JOIN jam_prizes pr ON pr.id = a.prize_id
         LEFT JOIN projects p ON p.id = a.project_id
         LEFT JOIN jam_prize_payments y ON y.award_id = a.id AND y.status IN ('paying', 'paid')
         WHERE a.user_id = ? AND (a.status NOT IN ('pending', 'awaiting_claim') OR j.results_status = 'frozen')
         ORDER BY a.created_at DESC
         LIMIT 100`,
      )
      .bind(userId)
      .all<Record<string, any>>()
  ).results;
  return rows.map((r) => {
    const labels = parseJson<Record<string, string>>(r.label_i18n, {});
    const label = (lang && labels?.[lang]) || labels?.en || Object.values(labels || {}).find((v) => typeof v === 'string' && v) || r.slot_key;
    return {
      id: r.id,
      jam_id: r.jam_id,
      jam_slug: r.jam_slug,
      jam_title: r.jam_title,
      prize_id: r.prize_id,
      slot_key: r.slot_key,
      track: r.track,
      label,
      label_i18n: labels,
      project_id: r.project_id ?? null,
      project_slug: r.project_slug ?? null,
      project_title: r.project_title ?? null,
      recipient_role: r.recipient_role,
      rank: r.rank ?? null,
      kind: r.kind,
      amount_pence: Number(r.amount_pence) || 0,
      config: parseJson<Record<string, unknown>>(r.config_json, {}),
      status: r.status,
      claim_due_at: r.claim_due_at ?? null,
      // a cash prize is paid outside the site: what is still missing, and what was sent (src/prize-payments.ts)
      check_reason: r.check_reason ?? null,
      winner_step: !!r.check_reason && WINNER_STEPS.includes(r.check_reason),
      ready: !!r.pay_ready_at,
      payment: r.pay_status === 'paid' ? { sent_at: r.paid_at, withheld: r.withheld_amount ? money(r.withheld_amount, r.pay_currency) : null, sent: money(r.sent_amount || 0, r.sent_currency || r.pay_currency), ref: r.external_ref } : null,
      being_paid: r.pay_status === 'paying',
      claimed_at: r.claimed_at ?? null,
      fulfilled_at: r.fulfilled_at ?? null,
      revoked_at: r.revoked_at ?? null,
      revoked_reason: r.revoked_reason ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  });
}

export async function getEarningsSummary(env: Env, u: User, summaryOnly: boolean, lang: string | null = null) {
  const s = await getSettings(env);
  const db = env.DB;
  const [orders, byGame, gameTotal, skills, jamAwards, promos] = await Promise.all([
    summaryOnly ? Promise.resolve({ results: [] as Record<string, any>[] }) : db.prepare(ORDERS_SQL).bind(u.id, 10, 0, null).all<Record<string, any>>(),
    summaryOnly
      ? Promise.resolve({ results: [] as Record<string, any>[] })
      : db
          .prepare(
            "SELECT p.id, p.title, p.slug, COUNT(*) AS n, SUM(x.price_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS gross, SUM(x.fee_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS fees, SUM(x.net_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS net FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp' AND x.provider != 'kept' GROUP BY x.project_id ORDER BY net DESC LIMIT 10",
          )
          .bind(u.id)
          .all<Record<string, any>>(),
    db
      .prepare(
        "SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM purchases WHERE owner_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp' AND provider != 'kept'",
      )
      .bind(u.id)
      .first(),
    summaryOnly
      ? db
          .prepare(
            "SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM skill_purchases WHERE owner_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp'",
          )
          .bind(u.id)
          .first()
          .then((total) => ({ total, by_game: [] }))
      : skillSalesOf(env, u.id),
    listUserAwards(db, u.id, lang),
    listUserPromos(db, u.id),
  ]);
  const priced = await db
    .prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND status != 'removed' AND (price_cents > 0 OR skill_price_cents > 0)")
    .bind(u.id)
    .first<{ n: number }>();
  const [pv, sb] = await Promise.all([payoutView(env, u.id, s), sellerBlock(env, u.id)]);
  const openSet = new Set<string>(OPEN_PAYOUT_STATUSES);
  const openPayout = (pv.payouts as Record<string, any>[]).find((p) => openSet.has(String(p.status))) || null;
  const withdrawablePence = Number((pv.balance as any).withdrawable ?? pv.balance.available ?? 0);
  const recipientLinked = !!pv.profile?.recipient_verified_at;
  const canWithdraw = canRequestWithdrawal({
    payoutsEnabled: !!s.payouts_enabled,
    eligible: !!pv.eligibility.ok,
    recipientLinked,
    hasOpenPayout: !!openPayout,
    gateBlocked: !!pv.gate,
    withdrawablePence,
    minPence: s.payout_min_cents,
  });
  const alipayEnabled = !!s.payout_alipay_enabled;
  const openCurrencies = openPayoutCurrencies(s.payout_recipient_currencies, alipayEnabled);
  const ratesNow = ratesAt(s);
  const gTot = (gameTotal || { n: 0, gross: 0, fees: 0, net: 0 }) as { n: number; gross: number; fees: number; net: number };
  const sTot = (skills.total || { n: 0, gross: 0, fees: 0, net: 0 }) as { n: number; gross: number; fees: number; net: number };

  return {
    gate: pv.gate,
    recipients: pv.recipients,
    mfa_ready: !!u.totp_enabled_at || !!(await db.prepare('SELECT 1 FROM passkeys WHERE user_id = ? LIMIT 1').bind(u.id).first()),
    seller: { has_account: !!pv.profile, ready: !sb, verified: pv.eligibility.ok, priced_items: priced?.n || 0 },
    balance: pv.balance,
    profile: pv.profile,
    eligibility: pv.eligibility,
    payouts: pv.payouts,
    ledger: pv.ledger,
    payouts_enabled: !!s.payouts_enabled,
    currency: CURRENCY,
    commission_change: s.commission_change_on
      ? { on: s.commission_change_on, cut: s.platform_fee_percent_next, open: s.platform_fee_open_percent_next, skill: s.skill_fee_percent_next }
      : null,
    payout_min_cents: s.payout_min_cents,
    hold_days: s.earnings_hold_days,
    jam_cash_prizes_enabled: !!s.jam_cash_prizes_enabled,
    jam_commercial_promos_enabled: !!(s.jam_commercial_promos_enabled && s.gbp_prices_confirmed),
    jam_awards: jamAwards,
    promos,
    fee_percent: s.platform_fee_percent,
    fee_open_percent: s.platform_fee_open_percent,
    skill_fee_percent: s.skill_fee_percent,
    game_sales: gameTotal,
    skill_sales: skills.total,
    by_skill: skills.by_game,
    by_game: byGame.results,
    orders: orders.results.map(enrichOrderRow),
    payments: stripeReady(env),
    paid_games: !!s.paid_games_enabled,
    alipay: alipayEnabled,
    user: pubUser(u),
    risk: await creatorRiskStatus(env, u.id),
    penalties: await creatorPenaltyView(env, u.id),
    safety: await openSafetyCheck(env, u.id),
    identity: { available: identityReady(env), check: pv.profile && identityReady(env) ? checkView(await creatorCheck(env, u.id)) : null },
    // Authoritative server-computed commerce policy & eligibility DTO for frontend pages (Earnings.tsx)
    policy: {
      currency: CURRENCY,
      payout_min_pence: s.payout_min_cents,
      hold_days: s.earnings_hold_days,
      hold_ms: holdMs(s),
      refund_window_hours: s.refund_window_hours,
      takedown_refund_days: TAKEDOWN_REFUND_DAYS,
      fee_percent: ratesNow.platform_fee_percent,
      fee_open_percent: ratesNow.platform_fee_open_percent,
      skill_fee_percent: ratesNow.skill_fee_percent,
      commission_change_at: commissionChangeAt(s),
      no_payout_countries: NO_PAYOUT_COUNTRIES,
      all_payout_currencies: PAYOUT_CURRENCIES,
      open_payout_currencies: openCurrencies,
      payout_countries_raw: s.payout_countries || '',
      recommended_tax_form: pv.profile ? taxFormFor(pv.profile.country) : null,
      country_open: pv.profile ? isPayoutCountryOpen(s.payout_countries, pv.profile.country, alipayEnabled) : true,
    },
    withdrawal_eligibility: {
      can_request: canWithdraw,
      has_open_payout: !!openPayout,
      open_payout_id: openPayout?.id || null,
      recipient_linked: recipientLinked,
      withdrawable_pence: withdrawablePence,
      min_pence: s.payout_min_cents,
    },
    summary: {
      total_sales: (gTot.n || 0) + (sTot.n || 0),
      total_gross_pence: (gTot.gross || 0) + (sTot.gross || 0),
      total_fees_pence: (gTot.fees || 0) + (sTot.fees || 0),
      total_net_pence: (gTot.net || 0) + (sTot.net || 0),
    },
  };
}

export async function getOrdersPage(env: Env, ownerId: string, projectId: string | null, limit: number, offset: number) {
  const [rows, tot] = await Promise.all([
    env.DB.prepare(ORDERS_SQL).bind(ownerId, limit, offset, projectId).all<Record<string, any>>(),
    env.DB.prepare(ORDERS_COUNT).bind(ownerId, projectId).first<{ n: number }>(),
  ]);
  return {
    orders: rows.results.map(enrichOrderRow),
    total: tot?.n || 0,
  };
}

export async function getProjectRevenue(
  env: Env,
  u: User,
  p: Project,
  origin: string,
  opts: { by?: string; days?: number; tz?: number },
) {
  const db = env.DB;
  const by = (['day', 'month', 'year'] as const).find((x) => x === opts.by) || 'day';
  const days = [7, 30, 90, 365].includes(Number(opts.days)) ? Number(opts.days) : 30;
  const tz = Math.max(-840, Math.min(840, Math.round(Number(opts.tz) || 0)));
  const shift = tz * 60000;
  const local = new Date(now() - shift);
  const today = local.toISOString().slice(0, 10);
  const Y = local.getUTCFullYear();
  const M = local.getUTCMonth();
  const first =
    by === 'year'
      ? await db
          .prepare(
            "SELECT MIN(created_at) AS t FROM (SELECT created_at FROM purchases WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid' AND provider != 'kept' UNION ALL SELECT created_at FROM skill_purchases WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid')",
          )
          .bind(p.owner_id, p.id)
          .first<{ t: number | null }>()
      : null;
  const firstYear = first?.t ? new Date(first.t - shift).getUTCFullYear() : Y;
  const periods: string[] =
    by === 'day'
      ? Array.from({ length: days }, (_, i) => new Date(Date.parse(today + 'T00:00:00Z') - (days - 1 - i) * 86400000).toISOString().slice(0, 10))
      : by === 'month'
        ? Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(Y, M - 11 + i, 1)).toISOString().slice(0, 7))
        : Array.from({ length: Math.min(10, Y - firstYear + 1) }, (_, i) => String(Y - Math.min(10, Y - firstYear + 1) + 1 + i));
  const from = Date.parse(by === 'day' ? periods[0] + 'T00:00:00Z' : by === 'month' ? periods[0] + '-01T00:00:00Z' : periods[0] + '-01-01T00:00:00Z') + shift;
  const KEY = `strftime('${by === 'day' ? '%Y-%m-%d' : by === 'month' ? '%Y-%m' : '%Y'}', (created_at - ?3) / 1000, 'unixepoch')`;
  const totals = (table: string) =>
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net,
        (SELECT COUNT(*) FROM ${table} WHERE owner_id = ?1 AND project_id = ?2 AND provider = 'stripe' AND status != 'paid'${table === 'purchases' ? ' AND duplicate = 0' : ' AND fee_cents + net_cents > 0'}) AS refunded
      FROM ${table} WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid' AND provider != 'kept' AND currency = 'gbp'`,
      )
      .bind(p.owner_id, p.id)
      .first<{ n: number; gross: number; fees: number; net: number; refunded: number }>();
  const perPeriod = (table: string) =>
    db
      .prepare(
        `SELECT ${KEY} AS k, COUNT(*) AS n, SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS gross, SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS fees, SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS net
      FROM ${table} WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid' AND provider != 'kept' AND currency = 'gbp' AND created_at >= ?4 GROUP BY k`,
      )
      .bind(p.owner_id, p.id, shift, from)
      .all<{ k: string; n: number; gross: number; fees: number; net: number }>();

  const [game, skill, gameRows, skillRows, s] = await Promise.all([
    totals('purchases'),
    totals('skill_purchases'),
    perPeriod('purchases'),
    perPeriod('skill_purchases'),
    getSettings(env),
  ]);
  const g = new Map(gameRows.results.map((r) => [r.k, r]));
  const k = new Map(skillRows.results.map((r) => [r.k, r]));
  const rows = periods.map((period) => {
    const a = g.get(period);
    const b = k.get(period);
    return {
      period,
      games: a?.n || 0,
      skills: b?.n || 0,
      gross: (a?.gross || 0) + (b?.gross || 0),
      fees: (a?.fees || 0) + (b?.fees || 0),
      net: (a?.net || 0) + (b?.net || 0),
    };
  });
  const inWindow = rows.reduce(
    (acc, r) => ({
      n: acc.n + r.games + r.skills,
      gross: acc.gross + r.gross,
      fees: acc.fees + r.fees,
      net: acc.net + r.net,
    }),
    { n: 0, gross: 0, fees: 0, net: 0 },
  );
  const gVal = game || { n: 0, gross: 0, fees: 0, net: 0, refunded: 0 };
  const sVal = skill || { n: 0, gross: 0, fees: 0, net: 0, refunded: 0 };
  return {
    project: {
      id: p.id,
      title: p.title,
      slug: p.slug,
      status: p.status,
      price_cents: p.price_cents,
      skill_price_cents: p.skill_price_cents || 0,
      cover: p.cover_key ? `${origin}/api/media/${p.cover_key}` : null,
    },
    mine: p.owner_id === u.id,
    by,
    days,
    game: gVal,
    skill: sVal,
    rows,
    summary: {
      in_window: inWindow,
      all_time: {
        sales: gVal.n + sVal.n,
        gross: gVal.gross + sVal.gross,
        fees: gVal.fees + sVal.fees,
        net: gVal.net + sVal.net,
        refunded: gVal.refunded + sVal.refunded,
      },
      split: p.price_cents > 0 ? splitSale(p.price_cents, s, freeSkillShared(p)) : null,
      skill_split: (p.skill_price_cents || 0) > 0 ? splitSkillSale(p.skill_price_cents || 0, s) : null,
    },
    currency: CURRENCY,
  };
}

export async function getProjectLedgerPage(env: Env, ownerId: string, projectId: string, limit: number, offset: number) {
  const [figures, lines] = await Promise.all([
    projectFigures(env, ownerId, projectId),
    projectEntries(env, ownerId, projectId, limit, offset),
  ]);
  return { figures, entries: lines.entries, total: lines.total };
}

export async function getOwnerLedgerSummary(env: Env, ownerId: string) {
  return ownerLedger(env, ownerId);
}

// Layer 3 HTTP adapter: a creator's sales, their selling account, account safety, and the prizes and promos they won.
import { AppError } from '../../env';
import { rateLimit, requireUser, sessionCookies, type Ctx } from '../../auth';
import { requireConfirmed, requireMfa } from '../../mfa';
import { accessProject } from '../../collab';
import { getSettings } from '../../settings';
import { requireEarningsAccess, requireEarningsAccessById, requireMonetizationLicense } from '../../license';
import { isLang } from '../../contracts/langs';
import { pageLang } from '../../consent-text';
import { activateProjectPromo, claimCashAward, switchAwardToFallback } from '../../jam-prizes';
import { prizeRecordHtml } from '../../prize-payments';
import { fileAppeal } from '../../risk';
import { answerSafety, emergencyOpen, emergencyStopSafety, factorsPredate, resendSafetyMail, verifySafetyEmergency, verifySafetyYes } from '../../safety';
import { acceptAgreement, openSeller, refreshSeller, resetSeller, sellerDashboard } from '../../sellers';
import { pageMeta, parsePage } from '../../paging';
import { esc } from '../../util';
import {
  getEarningsSummary,
  getOrdersPage,
  getProjectRevenue,
  listUserPromos,
  streamOrdersCsv,
} from '../../services/earnings';
import { endOtherSessionsForUser } from '../../services/users';
import { keptFeeSql, keptGrossSql, keptNetSql } from '../../earnings';
import { createRouter } from './shared';
import type {} from '../../sandbox/stage';

const api = createRouter();
const reqLang = (c: Ctx) => {
  const q = c.req.query('lang');
  return q && isLang(q) ? q : pageLang(c.req.raw);
};

api.get('/console/earnings', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  const summaryOnly = c.req.query('summary') === '1';
  const sbxSso = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
    ? await (await import('../../sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, c.get('site'))
    : false;
  c.header('cache-control', 'private, no-store');
  return c.json(await getEarningsSummary(c.env, u, summaryOnly, reqLang(c), { sbxSso }));
});

// The creator's selling account (src/sellers.ts): buyers pay the creator there, and the payment service checks who they are,
// pays the money out to their bank and makes their tax forms. The account's bank details and money are behind these links,
// so each needs a fresh check with an authenticator app or a passkey, as changing the account's email does.
const originsOf = (c: Ctx) => {
  const play = c.get('sites')?.play || c.get('origin'), creator = c.get('sites')?.creator || c.get('origin');
  return { play: play.replace(/\/+$/, ''), creator: creator.replace(/\/+$/, '') };
};
api.post('/billing/seller-account', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  // a creator license opens one; an account already open can always be finished or corrected
  if (!u.stripe_account) await requireMonetizationLicense(c.env, u.id, 'A valid creator license is required to open a selling account.');
  const b = await c.req.json<{ country?: unknown; agree?: unknown }>().catch(() => ({} as { country?: unknown; agree?: unknown }));
  return c.json(await openSeller(c.env, u, b, originsOf(c)));
});
// Never tied to a license: the money in the account is the creator's.
api.post('/billing/seller-account/dashboard', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  return c.json(await sellerDashboard(c.env, u, originsOf(c)));
});
api.post('/billing/seller-account/reset', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  await resetSeller(c.env, u);
  return c.json({ ok: true });
});
api.post('/billing/seller-account/refresh', async (c) => c.json(await refreshSeller(c.env, requireUser(c))));
// A newer Creator Distribution Agreement, accepted by a creator who already sells.
api.post('/billing/seller-account/agreement', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ agree?: unknown }>().catch(() => ({} as { agree?: unknown }));
  if (b.agree !== true) throw new AppError(400, 'Accept the Creator Distribution Agreement to open a selling account.', 'agreement_required');
  await acceptAgreement(c.env, u.id);
  return c.json({ ok: true });
});

// Commercial promo vouchers (Phase 1B): list & activate pending_activation vouchers on live paid games.
const getPromos = async (c: Ctx) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  return c.json({
    promos: await listUserPromos(c.env.DB, u.id),
    enabled: !!(s.jam_commercial_promos_enabled && s.usd_prices_confirmed),
  });
};
const activatePromo = async (c: Ctx) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'promoact:' + u.id, 30, 3600);
  const promo = await activateProjectPromo(c.env, u.id, String(c.req.param('id') || ''));
  return c.json({ ok: true, promo });
};
api.get('/console/promos', getPromos);
api.get('/me/promos', getPromos);
api.post('/console/promos/:id/activate', activatePromo);
api.post('/me/promos/:id/activate', activatePromo);

// Cash contest award claim & closed-country non-cash fallback (Phase 2): NEVER gated on a creator license.
api.post('/console/awards/:id/claim', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  await rateLimit(c.env, 'awardclaim:' + u.id, 20, 3600);
  const b = await c.req
    .json<{ rules_accepted?: unknown; age_18_confirmed?: unknown }>()
    .catch(() => ({} as { rules_accepted?: unknown; age_18_confirmed?: unknown }));
  const awardId = c.req.param('id');
  const res = await claimCashAward(c.env, u.id, awardId, {
    rulesAccepted: b.rules_accepted === true,
    age18Confirmed: b.age_18_confirmed === true,
    mfaVerified: true,
  });
  return c.json({ ok: true, award_id: awardId, ...res });
});

// The switch passes the same checks as a cash claim (review 2026-12-19 C1): fresh two-step verification, the rules
// and 18+ confirmations, and the country an admin recorded for the winner (a country sent with the request is ignored).
api.post('/console/awards/:id/fallback', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  await rateLimit(c.env, 'awardfallback:' + u.id, 20, 3600);
  const b = await c.req
    .json<{ rules_accepted?: unknown; age_18_confirmed?: unknown }>()
    .catch(() => ({} as { rules_accepted?: unknown; age_18_confirmed?: unknown }));
  const res = await switchAwardToFallback(c.env, u.id, c.req.param('id'), {
    rulesAccepted: b.rules_accepted === true,
    age18Confirmed: b.age_18_confirmed === true,
    mfaVerified: true,
  });
  return c.json({ ok: true, ...res });
});

// A statement of a prize that was sent, to print: the winner's own.
api.get('/console/awards/:id/record', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  c.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
  return c.html(await prizeRecordHtml(c.env, u.id, c.req.param('id')));
});

// "Was this you?" account safety track
api.post('/console/safety/:id', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ answer?: string }>().catch(() => ({} as { answer?: string }));
  const yes = b.answer === 'yes';
  if (yes) {
    await requireConfirmed(c);
    await requireMfa(c);
    if (!(await factorsPredate(c.env, u.id, c.req.param('id')))) {
      await rateLimit(c.env, 'safetymail:' + u.id, 5, 3600);
      await resendSafetyMail(c.env, u.id, c.req.param('id'));
      throw new AppError(403, 'Your sign-in methods changed recently, so please answer from your email. We sent a link to the address your account had before the changes.', 'answer_by_email');
    }
  }
  if (!(await answerSafety(c.env, u.id, c.req.param('id'), yes))) {
    throw new AppError(409, 'This check was already answered.', 'answered');
  }
  if (!yes) await endOtherSessionsForUser(c.env, c.req.raw, c.get('site'), u.id);
  return c.json({ ok: true });
});

/** The small page behind the links in safetyCheckMail: a message, or a question with one button. */
const safetyPage = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><main style="font:16px/1.5 system-ui;max-width:32em;margin:3em auto;padding:0 1em">${body}</main>`;
const safetyNote = (text: string, title = 'Account safety') => safetyPage(title, `<p>${esc(text)}</p>`);
const safetyAsk = (kind: 'emergency' | 'yes', id: string, sig: string, title: string, text: string, button: string, color: string) => safetyPage(title, `<h1 style="font-size:20px;margin:0 0 12px">${esc(title)}</h1><p>${esc(text)}</p><form method="post" action="/api/safety/${kind}"><input type="hidden" name="id" value="${esc(id)}"><input type="hidden" name="sig" value="${esc(sig)}"><button type="submit" style="font:inherit;padding:10px 18px;border-radius:6px;border:0;background:${color};color:#fff;cursor:pointer">${esc(button)}</button></form>`);

// "Yes, it was me" from safetyCheckMail: the link only the account's earlier address was sent
api.get('/safety/yes', async (c) => {
  const id = c.req.query('id') || '', sig = c.req.query('sig') || '';
  const row = await verifySafetyYes(c.env, id, sig);
  c.header('cache-control', 'no-store');
  if (!row) return c.html(safetyNote('This link is not valid.'), 400);
  if (row.status !== 'pending') return c.html(safetyNote('This safety check was already answered.'), 409);
  return c.html(safetyAsk('yes', row.id, sig, 'Did you make these changes?', 'Confirm only if you changed how your account signs in and asked for your selling account. You can then open it again.', 'Yes, it was me', '#166534'));
});

api.post('/safety/yes', async (c) => {
  const f = await c.req.parseBody().catch(() => ({} as Record<string, any>));
  const row = await verifySafetyYes(c.env, String(f.id || ''), String(f.sig || ''));
  c.header('cache-control', 'no-store');
  if (!row) return c.html(safetyNote('This link is not valid.'), 400);
  if (!(await answerSafety(c.env, row.user_id, row.id, true))) return c.html(safetyNote('This safety check was already answered.'), 409);
  return c.html(safetyNote('Thank you. You can open your selling account again.'));
});

// 1-click emergency stop from safetyCheckMail
api.get('/safety/emergency', async (c) => {
  const id = c.req.query('id') || '';
  const sig = c.req.query('sig') || '';
  const row = await verifySafetyEmergency(c.env, id, sig);
  c.header('cache-control', 'no-store');
  if (!row) return c.html(safetyNote('This link is not valid.'), 400);
  if (row.status === 'no') return c.html(safetyNote('The way into your selling account is already locked and every device was signed out. Contact support when you are ready to unlock it.'));
  if (!emergencyOpen(row)) return c.html(safetyNote('This safety check was already answered.'), 409);
  return c.html(safetyAsk('emergency', row.id, sig, 'Lock your selling account?', 'Confirm to lock the way into your selling account, undo the recent changes to your email and sign-in methods, disconnect every agent and sign out every device on your HearthCade account. Your games stay on sale.', "No, it wasn't me. Lock it now", '#b91c1c'));
});

api.post('/safety/emergency', async (c) => {
  const ct = (c.req.header('content-type') || '').toLowerCase();
  let id: unknown = c.req.query('id');
  let sig: unknown = c.req.query('sig');
  if (ct.includes('application/json')) {
    const b = await c.req.json<{ id?: unknown; sig?: unknown }>().catch(() => ({} as { id?: unknown; sig?: unknown }));
    id = b.id ?? id;
    sig = b.sig ?? sig;
  } else if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
    const f = await c.req.parseBody().catch(() => ({} as Record<string, any>));
    id = f.id ?? id;
    sig = f.sig ?? sig;
  }
  const wantsJson = ct.includes('application/json') || (c.req.header('accept') || '').includes('application/json');
  const res = await emergencyStopSafety(c.env, String(id || ''), String(sig || ''));
  c.header('cache-control', 'no-store');
  if (!res.ok) {
    const status = res.reason === 'answered' ? 409 : 400;
    const msg = res.reason === 'answered' ? 'This check was already answered.' : 'This link is not valid.';
    if (wantsJson) return c.json({ ok: false, error: msg, code: res.reason }, status);
    return c.html(safetyNote(msg), status);
  }
  for (const sc of sessionCookies(c.env, c.req.raw, '', 0, c.get('site'))) c.header('set-cookie', sc, { append: true });
  if (wantsJson) return c.json({ ok: true, already: res.already });
  return c.html(safetyNote('Done. The way into your selling account is locked, recent changes to your email and sign-in methods were undone, and every device was signed out. Contact support when you are ready to unlock it.', 'Selling account locked'));
});

api.post('/console/earnings/risk/appeal', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ statement?: string }>().catch(() => ({} as { statement?: string }));
  return c.json(await fileAppeal(c.env, await getSettings(c.env), u.id, String(b.statement || '')));
});

// Orders & streaming CSV export (LIMIT 500 keyset cursor + spreadsheet formula injection escaping)
api.get('/console/earnings/orders', async (c) => {
  const u = requireUser(c);
  const pg = parsePage((k) => c.req.query(k), 10, 100);
  const proj = c.req.query('project') ? (await accessProject(c.env, u, String(c.req.query('project')), 'finance_read')).p : null;
  if (proj) await requireEarningsAccessById(c.env, proj.owner_id);
  else await requireEarningsAccess(c.env, u);
  const owner = proj ? proj.owner_id : u.id;
  const project = proj ? proj.id : null;
  const res = await getOrdersPage(c.env, owner, project, pg.limit, pg.offset);
  c.header('cache-control', 'private, no-store');
  return c.json({ orders: res.orders, ...pageMeta(res.total, pg.page, pg.per_page) });
});

api.get('/console/earnings/orders.csv', async (c) => {
  const u = requireUser(c);
  const proj = c.req.query('project') ? (await accessProject(c.env, u, String(c.req.query('project')), 'finance_read')).p : null;
  if (proj) await requireEarningsAccessById(c.env, proj.owner_id);
  else await requireEarningsAccess(c.env, u);
  await rateLimit(c.env, 'revexport:' + u.id, 30, 3600);
  const owner = proj ? proj.owner_id : u.id;
  const project = proj ? proj.id : null;
  const filename = proj ? `${proj.slug}-orders.csv` : 'earnings-orders.csv';
  return new Response(streamOrdersCsv(c.env, owner, project), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'private, no-store',
    },
  });
});

// Project revenue & orders
api.get('/console/projects/:id/revenue', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  const origin = c.get('reqOrigin') || c.get('origin');
  c.header('cache-control', 'private, no-store');
  return c.json(
    await getProjectRevenue(c.env, u, p, origin, {
      by: c.req.query('by'),
      days: Number(c.req.query('days')),
      tz: Number(c.req.query('tz')),
    }),
  );
});

api.get('/console/projects/:id/revenue/orders', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  await rateLimit(c.env, 'revexport:' + u.id, 30, 3600);
  const pg = parsePage((k) => c.req.query(k), 50, 200);
  const res = await getOrdersPage(c.env, p.owner_id, p.id, pg.limit, pg.offset);
  c.header('cache-control', 'private, no-store');
  return c.json({ orders: res.orders, ...pageMeta(res.total, pg.page, pg.per_page) });
});

api.get('/console/projects/:id/revenue/orders.csv', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  await rateLimit(c.env, 'revexport:' + u.id, 30, 3600);
  return new Response(streamOrdersCsv(c.env, p.owner_id, p.id), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${p.slug}-orders.csv"`,
      'cache-control': 'private, no-store',
    },
  });
});

api.get('/console/earnings/by-game', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  const db = c.env.DB;
  const pg = parsePage((k) => c.req.query(k), 10, 100);
  const [rows, tot] = await Promise.all([
    db
      .prepare(
        `SELECT p.id, p.title, p.slug, COUNT(*) AS n, SUM(${keptGrossSql('x.')}) AS gross, SUM(${keptFeeSql('x.')}) AS fees, SUM(${keptNetSql('x.')}) AS net FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND x.currency = 'usd' AND x.provider NOT IN ('kept', 'chargeback_kept') GROUP BY x.project_id ORDER BY net DESC, p.title ASC LIMIT ? OFFSET ?`,
      )
      .bind(u.id, pg.limit, pg.offset)
      .all(),
    db
      .prepare(
        "SELECT COUNT(DISTINCT x.project_id) AS n FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND x.currency = 'usd' AND x.provider NOT IN ('kept', 'chargeback_kept')",
      )
      .bind(u.id)
      .first<{ n: number }>(),
  ]);
  return c.json({ by_game: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

api.get('/console/earnings/by-skill', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  const db = c.env.DB;
  const pg = parsePage((k) => c.req.query(k), 10, 100);
  const [rows, tot] = await Promise.all([
    db
      .prepare(
        `SELECT p.id, p.title, p.slug, p.skill_copies AS copies, COUNT(x.id) AS n, COALESCE(SUM(${keptGrossSql('x.')}), 0) AS gross, COALESCE(SUM(${keptFeeSql('x.')}), 0) AS fees, COALESCE(SUM(${keptNetSql('x.')}), 0) AS net FROM projects p LEFT JOIN skill_purchases x ON x.project_id = p.id AND x.status = 'paid' AND x.currency = 'usd' WHERE p.owner_id = ? AND (p.open_implementation = 1 OR x.id IS NOT NULL) GROUP BY p.id ORDER BY net DESC, copies DESC, p.title ASC LIMIT ? OFFSET ?`,
      )
      .bind(u.id, pg.limit, pg.offset)
      .all(),
    db
      .prepare(
        "SELECT COUNT(DISTINCT p.id) AS n FROM projects p LEFT JOIN skill_purchases x ON x.project_id = p.id AND x.status = 'paid' AND x.currency = 'usd' WHERE p.owner_id = ? AND (p.open_implementation = 1 OR x.id IS NOT NULL)",
      )
      .bind(u.id)
      .first<{ n: number }>(),
  ]);
  return c.json({ by_skill: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

export { api as earningsRoutes };

// Layer 3 HTTP Adapter: Creator Earnings, Revenue, Ledger, Safety, Settlement & Payouts.
import { AppError, bad } from '../../env';
import { clientNet, rateLimit, requireUser, sessionCookies, type Ctx } from '../../auth';
import { requireConfirmed, requireMfa, requireMfaIfStrong } from '../../mfa';
import { accessProject } from '../../collab';
import { can } from '../../collab-core';
import { getSettings } from '../../settings';
import { requireEarningsAccess, requireEarningsAccessById } from '../../license';
import { CURRENCY, parsePounds } from '../../contracts/commerce';
import { isLang } from '../../contracts/langs';
import { pageLang } from '../../consent-text';
import { checkView, creatorCheck, identityReady, startCheck } from '../../identity';
import { activateProjectPromo, claimCashAward, switchAwardToFallback } from '../../jam-prizes';
import { prizeRecordHtml } from '../../prize-payments';
import { payoutRecordHtml } from '../../payout-record';
import {
  authorizePayout,
  bindRecipient,
  cancelPayout,
  cancelUnfunded,
  confirmReceipt,
  creatorProfileView,
  payoutRequirements,
  payoutView,
  requestPayout,
  setProfile,
} from '../../payouts';
import {
  decideChange,
  memberPayoutView,
  ownerChanges,
  prepareAccountChange,
  prepareProfileChange,
} from '../../payout-delegation';
import { fileAppeal } from '../../risk';
import { fileFindingAppeal } from '../../risk-penalty';
import { answerSafety, emergencyOpen, emergencyStopSafety, factorsPredate, resendSafetyMail, verifySafetyEmergency, verifySafetyYes } from '../../safety';
import { linkAuthorize, linkQuote, linkView } from '../../settlement';
import { pageMeta, parsePage } from '../../paging';
import { esc } from '../../util';
import {
  getEarningsSummary,
  getOrdersPage,
  getOwnerLedgerSummary,
  getProjectLedgerPage,
  getProjectRevenue,
  listUserPromos,
  streamOrdersCsv,
} from '../../services/earnings';
import { endOtherSessionsForUser } from '../../services/users';
import { createRouter } from './shared';

const api = createRouter();
const WISE_QUOTE_PER_MIN = 120;
const reqLang = (c: Ctx) => {
  const q = c.req.query('lang');
  return q && isLang(q) ? q : pageLang(c.req.raw);
};

api.get('/console/earnings', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  const summaryOnly = c.req.query('summary') === '1';
  c.header('cache-control', 'private, no-store');
  return c.json(await getEarningsSummary(c.env, u, summaryOnly, reqLang(c)));
});

// Commercial promo vouchers (Phase 1B): list & activate pending_activation vouchers on live paid games.
const getPromos = async (c: Ctx) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  return c.json({
    promos: await listUserPromos(c.env.DB, u.id),
    enabled: !!(s.jam_commercial_promos_enabled && s.gbp_prices_confirmed),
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
// and 18+ confirmations, and the country on the payout details (a country sent with the request is ignored).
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

// A statement of a prize that was sent, to print: the winner's own, never a withdrawal's record.
api.get('/console/awards/:id/record', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  c.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
  return c.html(await prizeRecordHtml(c.env, u.id, c.req.param('id')));
});

api.get('/console/earnings/ledger', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  const pv = await payoutView(c.env, u.id, await getSettings(c.env));
  c.header('cache-control', 'private, no-store');
  return c.json({ balance: pv.balance, ledger: pv.ledger, currency: CURRENCY });
});

api.get('/console/earnings/withdrawals', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  const pv = await payoutView(c.env, u.id, await getSettings(c.env));
  c.header('cache-control', 'private, no-store');
  return c.json({ withdrawals: pv.payouts, gate: pv.gate, currency: CURRENCY });
});

api.get('/console/earnings/withdrawals/:id/record', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  return c.html(await payoutRecordHtml(c.env, u.id, c.req.param('id')), 200, { 'cache-control': 'private, no-store' });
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
  if (!yes) {
    await cancelUnfunded(c.env, u.id, 'Cancelled: you told us recent changes to your account were not you');
    await endOtherSessionsForUser(c.env, c.req.raw, c.get('site'), u.id);
  }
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
  return c.html(safetyAsk('yes', row.id, sig, 'Did you make these changes?', 'Confirm only if you changed how your account signs in and where your earnings are paid. Withdrawals then continue.', 'Yes, it was me', '#166534'));
});

api.post('/safety/yes', async (c) => {
  const f = await c.req.parseBody().catch(() => ({} as Record<string, any>));
  const row = await verifySafetyYes(c.env, String(f.id || ''), String(f.sig || ''));
  c.header('cache-control', 'no-store');
  if (!row) return c.html(safetyNote('This link is not valid.'), 400);
  if (!(await answerSafety(c.env, row.user_id, row.id, true))) return c.html(safetyNote('This safety check was already answered.'), 409);
  return c.html(safetyNote('Thank you. Your withdrawals continue.'));
});

// 1-click emergency stop from safetyCheckMail
api.get('/safety/emergency', async (c) => {
  const id = c.req.query('id') || '';
  const sig = c.req.query('sig') || '';
  const row = await verifySafetyEmergency(c.env, id, sig);
  c.header('cache-control', 'no-store');
  if (!row) return c.html(safetyNote('This link is not valid.'), 400);
  if (row.status === 'no') return c.html(safetyNote('Your payout details are already locked and all sessions were signed out. Contact support when you are ready to unlock them.'));
  if (!emergencyOpen(row)) return c.html(safetyNote('This safety check was already answered.'), 409);
  return c.html(safetyAsk('emergency', row.id, sig, 'Lock your payout details?', 'Confirm to lock your payout details, cancel withdrawals not yet sent, undo the recent changes to your email and sign-in methods, disconnect every agent and sign out every device on your HearthCade account.', "No, it wasn't me: lock payouts now", '#b91c1c'));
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
  if (!res.already) {
    await cancelUnfunded(c.env, res.userId, 'Cancelled: you told us recent changes to your account were not you').catch((e) =>
      console.error('emergency cancelUnfunded failed', res.userId, (e as Error).message),
    );
  }
  for (const sc of sessionCookies(c.env, c.req.raw, '', 0, c.get('site'))) c.header('set-cookie', sc, { append: true });
  if (wantsJson) return c.json({ ok: true, already: res.already });
  return c.html(safetyNote('Done. Your payout details are locked, recent changes to your email and sign-in methods were undone, all sessions were signed out, and withdrawals not yet sent were cancelled. Contact support when you are ready to unlock them.', 'Payout details locked'));
});

// Final settlement opened from emailed link (src/settlement.ts)
const settleLimit = (c: Ctx) => rateLimit(c.env, 'settle:' + clientNet(c.req.raw), 60, 3600);
api.get('/settlement/:token', async (c) => {
  await settleLimit(c);
  return c.json(await linkView(c.env, c.req.param('token')));
});
api.post('/settlement/:token/quote', async (c) => {
  await settleLimit(c);
  return c.json({ ok: true, quote: await linkQuote(c.env, c.req.param('token')) });
});
api.post('/settlement/:token/authorize', async (c) => {
  await settleLimit(c);
  const b = await c.req.json<{ id?: string; quote?: string; receive?: number }>().catch(() => ({} as { id?: string; quote?: string; receive?: number }));
  return c.json(await linkAuthorize(c.env, c.req.param('token'), String(b.id || ''), undefined, { quote: b.quote ?? null, receive: b.receive ?? null }));
});

api.post('/console/earnings/risk/appeal', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ statement?: string; finding?: string }>().catch(() => ({} as { statement?: string; finding?: string }));
  // with `finding`: an appeal about a confirmed risk finding, inside its penalty's 30-day window (src/risk-penalty.ts)
  if (b.finding) return c.json(await fileFindingAppeal(c.env, await getSettings(c.env), u.id, String(b.finding), String(b.statement || '')));
  return c.json(await fileAppeal(c.env, await getSettings(c.env), u.id, String(b.statement || '')));
});

// Payout profile, identity & requirements
api.put('/console/payout-profile', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await requireConfirmed(c);
  await requireMfaIfStrong(c);
  await rateLimit(c.env, 'payoutprof:' + u.id, 10, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ profile: creatorProfileView(await setProfile(c.env, u.id, b, await getSettings(c.env))) });
});

api.get('/console/identity', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  c.header('cache-control', 'private, no-store');
  return c.json({ available: identityReady(c.env), check: checkView(await creatorCheck(c.env, u.id)) });
});

api.post('/console/identity', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await requireConfirmed(c);
  await rateLimit(c.env, 'identity:' + u.id, 10, 3600);
  const back = `${String(c.get('sites')?.creator || c.get('origin') || '').replace(/\/+$/, '')}/console/earnings?identity=1`;
  return c.json(await startCheck(c.env, u.id, { lang: u.lang || undefined, returnTo: back }));
});

api.get('/console/payout-requirements', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await rateLimit(c.env, 'payoutreqs:' + u.id, 30, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  c.header('cache-control', 'private, no-store');
  return c.json(await payoutRequirements(c.env, await getSettings(c.env), u.id));
});

api.post('/console/payout-requirements', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await rateLimit(c.env, 'payoutreqs:' + u.id, 60, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b = await c.req.json<{ type?: unknown; details?: unknown }>().catch(() => ({} as { type?: unknown; details?: unknown }));
  c.header('cache-control', 'private, no-store');
  return c.json(await payoutRequirements(c.env, await getSettings(c.env), u.id, b));
});

api.put('/console/payout-recipient', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await requireMfa(c);
  await rateLimit(c.env, 'payoutrcpt:' + u.id, 10, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ profile: creatorProfileView(await bindRecipient(c.env, await getSettings(c.env), u.id, b)) });
});

// Delegated payout changes per project
api.get('/console/projects/:id/payout', async (c) => {
  const u = requireUser(c);
  const { p, access } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  c.header('cache-control', 'private, no-store');
  return c.json({ ...(await memberPayoutView(c.env, p.owner_id, p.id, can(access, 'finance'))), mine: p.owner_id === u.id });
});

const delegateReqs = async (c: Ctx) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id') || '', 'finance');
  await requireEarningsAccessById(c.env, p.owner_id);
  await rateLimit(c.env, 'payoutreqs:' + u.id, 60, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b =
    c.req.method === 'POST'
      ? await c.req.json<{ type?: unknown; details?: unknown }>().catch(() => ({} as { type?: unknown; details?: unknown }))
      : null;
  c.header('cache-control', 'private, no-store');
  return c.json(await payoutRequirements(c.env, await getSettings(c.env), p.owner_id, b));
};
api.get('/console/projects/:id/payout/requirements', delegateReqs);
api.post('/console/projects/:id/payout/requirements', delegateReqs);

api.put('/console/projects/:id/payout/profile', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'finance');
  await requireEarningsAccessById(c.env, p.owner_id);
  await requireMfa(c);
  await requireConfirmed(c);
  await rateLimit(c.env, 'payoutprof:' + u.id, 10, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ change: await prepareProfileChange(c.env, await getSettings(c.env), p.owner_id, p.id, u.id, b) });
});

api.put('/console/projects/:id/payout/account', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'finance');
  await requireEarningsAccessById(c.env, p.owner_id);
  await requireMfa(c);
  await requireConfirmed(c);
  await rateLimit(c.env, 'payoutrcpt:' + u.id, 10, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ change: await prepareAccountChange(c.env, await getSettings(c.env), p.owner_id, p.id, u.id, b) });
});

api.get('/console/payout-changes', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  c.header('cache-control', 'private, no-store');
  return c.json({ changes: await ownerChanges(c.env, u.id) });
});

api.post('/console/payout-changes/:id/confirm', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await requireMfa(c);
  await rateLimit(c.env, 'payoutrcpt:' + u.id, 10, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await decideChange(c.env, await getSettings(c.env), u.id, c.req.param('id'), true, b));
});

api.post('/console/payout-changes/:id/reject', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  return c.json(await decideChange(c.env, await getSettings(c.env), u.id, c.req.param('id'), false, {}));
});

// Payout requests & confirmations
api.post('/console/payouts', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await requireConfirmed(c);
  await rateLimit(c.env, 'payoutreq:' + u.id, 10, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b = await c.req
    .json<{ amount_pence?: unknown; amount?: unknown }>()
    .catch(() => ({} as { amount_pence?: unknown; amount?: unknown }));
  const amount = b.amount_pence != null ? Number(b.amount_pence) : parsePounds(b.amount);
  if (amount == null || !Number.isFinite(amount)) throw bad('Enter the amount to withdraw, in pounds.');
  const s = await getSettings(c.env);
  const quote = await requestPayout(c.env, s, u.id, amount);
  return c.json({ ok: true, quote, ...(await payoutView(c.env, u.id, s)) });
});

api.post('/console/payouts/:id/authorize', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await requireMfa(c);
  await rateLimit(c.env, 'payoutauth:' + u.id, 20, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b = await c.req.json<{ quote?: string; receive?: number }>().catch(() => ({} as { quote?: string; receive?: number }));
  const r = await authorizePayout(c.env, u.id, c.req.param('id'), undefined, await getSettings(c.env), {
    quote: b.quote ?? null,
    receive: b.receive ?? null,
  });
  return c.json({ ok: true, ...r, ...(await payoutView(c.env, u.id)) });
});

api.post('/console/payouts/:id/cancel', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await cancelPayout(c.env, u.id, c.req.param('id'));
  return c.json({ ok: true, ...(await payoutView(c.env, u.id)) });
});

api.post('/console/payouts/:id/received', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  await confirmReceipt(c.env, u.id, c.req.param('id'));
  return c.json({ ok: true, ...(await payoutView(c.env, u.id)) });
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

api.get('/console/projects/:id/ledger', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  const pg = parsePage((k) => c.req.query(k), 15, 100);
  const res = await getProjectLedgerPage(c.env, p.owner_id, p.id, pg.limit, pg.offset);
  c.header('cache-control', 'private, no-store');
  return c.json({ figures: res.figures, entries: res.entries, ...pageMeta(res.total, pg.page, pg.per_page) });
});

api.get('/console/earnings/by-project', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  c.header('cache-control', 'private, no-store');
  return c.json(await getOwnerLedgerSummary(c.env, u.id));
});

api.get('/console/earnings/by-game', async (c) => {
  const u = requireUser(c);
  await requireEarningsAccess(c.env, u);
  const db = c.env.DB;
  const pg = parsePage((k) => c.req.query(k), 10, 100);
  const [rows, tot] = await Promise.all([
    db
      .prepare(
        "SELECT p.id, p.title, p.slug, COUNT(*) AS n, SUM(x.price_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS gross, SUM(x.fee_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS fees, SUM(x.net_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS net FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp' AND x.provider != 'kept' GROUP BY x.project_id ORDER BY net DESC, p.title ASC LIMIT ? OFFSET ?",
      )
      .bind(u.id, pg.limit, pg.offset)
      .all(),
    db
      .prepare(
        "SELECT COUNT(DISTINCT x.project_id) AS n FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND x.provider != 'kept'",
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
        "SELECT p.id, p.title, p.slug, p.skill_copies AS copies, COUNT(x.id) AS n, COALESCE(SUM(x.price_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)), 0) AS gross, COALESCE(SUM(x.fee_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)), 0) AS fees, COALESCE(SUM(x.net_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)), 0) AS net FROM projects p LEFT JOIN skill_purchases x ON x.project_id = p.id AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp' WHERE p.owner_id = ? AND (p.open_implementation = 1 OR x.id IS NOT NULL) GROUP BY p.id ORDER BY net DESC, copies DESC, p.title ASC LIMIT ? OFFSET ?",
      )
      .bind(u.id, pg.limit, pg.offset)
      .all(),
    db
      .prepare(
        "SELECT COUNT(DISTINCT p.id) AS n FROM projects p LEFT JOIN skill_purchases x ON x.project_id = p.id AND x.status = 'paid' WHERE p.owner_id = ? AND (p.open_implementation = 1 OR x.id IS NOT NULL)",
      )
      .bind(u.id)
      .first<{ n: number }>(),
  ]);
  return c.json({ by_skill: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

export { api as earningsRoutes };

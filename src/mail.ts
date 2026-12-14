// Email to users through Cloudflare Email Service (the EMAIL send_email binding). Sending needs the site's domain onboarded
// as a sending domain (Dashboard: Compute > Email Service > Email Sending). Without the binding or the domain, email is
// skipped or fails quietly for courtesy emails (refunds). Signing up and signing in are emailed too
// (src/auth-mail.ts), so there a failed send is reported to the person instead of passed over.
import type { Env } from './env';
import { canonicalEmailKey } from './email-auth';
import { getSettings } from './settings';
import { resolveSiteOrigins } from './sites';
import { now } from './util';

export interface Mail { to: string; subject: string; text: string; html: string }
export type MailPriority = 'auth' | 'security' | 'txn' | 'admin' | 'bulk';

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const gbp = (pence: number) => `£${(pence / 100).toFixed(2)}`;   // GBP (src/money.ts)
const originOf = (env: Env) => env.PUBLIC_ORIGIN || 'https://hearthcade.com';
const creatorOriginOf = (env: Env) => resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: originOf(env) }, new URL(originOf(env))).creator;

/** Local development only (DEV_MAIL "1" with the local driver): the last emails, read back by tests through /api/dev/mail. */
export const devOutbox: (Mail & { at: number })[] = [];
export const devMailOn = (env: Env) => env.DEV_MAIL === '1' && env.DEPLOY_DRIVER === 'local';

/** The live test scripts (tests/live-auth.mjs) against a deployed platform: with the TEST_MAIL_TOKEN secret in the
 *  x-test-mail header, sign-up and sign-in for an @example.com address (reserved, nobody's inbox) answer with the link
 *  token or code instead of emailing it. Any other address, a missing or wrong token, or no secret: email as usual. */
export function testMailbox(env: Env, req: Request, email: string): boolean {
  const want = env.TEST_MAIL_TOKEN || '', got = req.headers.get('x-test-mail') || '';
  if (want.length < 32 || got.length !== want.length || !/@example\.com$/.test(email)) return false;
  let d = 0; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}

/** Every email opens with HearthCade's mark (the Play logo, web/public/icons/mark-play.png) above the message. */
export function withMark(env: Env, html: string, brand: string): string {
  return `<div style="margin:0 0 18px"><img src="${esc(originOf(env))}/icons/mark-play.png" width="40" height="40" alt="${esc(brand)}" style="display:block;width:40px;height:40px;border:0"></div>${html}`;
}

const SUPPRESSED_TTL_S = 30 * 86400;
const BAD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function isBlockedAddress(to: string): boolean {
  if (!to || to.length > 254 || !BAD_EMAIL_RE.test(to)) return true;
  const domain = to.slice(to.lastIndexOf('@') + 1).toLowerCase();
  return domain === 'invalid' || domain.endsWith('.invalid')
    || domain === 'example' || domain.endsWith('.example')
    || domain === 'localhost' || domain.endsWith('.localhost');
}

export async function sendMail(env: Env, input: Mail, opts?: { priority?: MailPriority }): Promise<boolean> {
  const to = String(input.to || '').trim();
  if (isBlockedAddress(to)) return false;
  const priority: MailPriority = opts?.priority || 'txn';
  const canon = canonicalEmailKey(to);
  const t = now();
  if (env.DB) {
    const suppressed = await env.DB.prepare('SELECT 1 FROM rate_limits WHERE k = ? AND reset_at > ?')
      .bind(`suppressed:${canon}`, t).first().catch(() => null);
    if (suppressed) return false;
  }
  if (!devMailOn(env) && !env.EMAIL) return false;
  const day = new Date(t).toISOString().slice(0, 10);
  const dailyKey = `maildaily:${day}`;
  const dailyLimit = Math.max(1, Number((env as any).MAIL_DAILY_LIMIT || 0) || 1000);
  if (env.DB) {
    const row = await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ? AND reset_at > ?')
      .bind(dailyKey, t).first<{ n: number }>().catch(() => null);
    const cur = Number(row?.n || 0);
    if (cur >= dailyLimit) return false;
    if (priority === 'bulk' && cur >= dailyLimit * 0.7) return false;
  }
  const bumpDaily = async () => {
    if (!env.DB) return;
    const d = new Date(t);
    const dayEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    await env.DB.prepare(
      `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 1, ?2)
       ON CONFLICT(k) DO UPDATE SET n = CASE WHEN reset_at <= ?3 THEN 1 ELSE n + 1 END, reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END`
    ).bind(dailyKey, dayEnd, t).run().catch(() => null);
  };
  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  const subject = String(input.subject || '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
  const m = { ...input, to, subject, html: withMark(env, input.html, brand) };
  if (devMailOn(env)) {
    devOutbox.push({ ...m, at: Date.now() });
    if (devOutbox.length > 200) devOutbox.shift();
    await bumpDaily();
    console.log(`[dev mail] to ${m.to}: ${m.subject}`);
    return true;
  }
  try {
    const host = new URL(originOf(env)).hostname.replace(/^www\./, '');
    await env.EMAIL!.send({ from: { email: `notifications@${host}`, name: brand }, to: m.to, subject: m.subject, text: m.text, html: m.html });
    await bumpDaily();
    return true;
  } catch (e) {
    const msg = String((e as Error)?.message || e || '');
    if (env.DB && /E_RECIPIENT_SUPPRESSED|permanent_bounce|suppressed/i.test(msg)) {
      await env.DB.prepare(
        `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 0, ?2)
         ON CONFLICT(k) DO UPDATE SET reset_at = ?2`
      ).bind(`suppressed:${canon}`, now() + SUPPRESSED_TTL_S * 1000).run().catch(() => null);
    }
    console.error('email not sent:', m.subject, msg);
    return false;
  }
}

// ---- refunds (src/refunds.ts) ---------------------------------------------------------------------------------------
const mailable = (e: string | null | undefined): e is string => !!e && !e.endsWith('.invalid');
interface RefundRow { id: string; status: string; origin: string | null; price_cents: number; decision_note: string | null; review_reason: string | null; gifted_by: string | null; buyer_email: string | null; buyer_name: string | null; payer_email: string | null; payer_name: string | null; creator_email: string | null; creator_name: string | null; title: string; slug: string; creator_net_cents: number | null; platform_fee_cents: number | null }
async function refundRow(env: Env, id: string): Promise<RefundRow | null> {
  return env.DB.prepare(`SELECT q.*, q.origin, p2.gifted_by, b.email AS buyer_email, b.name AS buyer_name, payer.email AS payer_email, payer.name AS payer_name, o.email AS creator_email, o.name AS creator_name, p.title, p.slug
    FROM refund_requests q JOIN projects p ON p.id = q.project_id LEFT JOIN purchases p2 ON p2.id = q.purchase_id LEFT JOIN users b ON b.id = q.user_id LEFT JOIN users payer ON payer.id = p2.gifted_by LEFT JOIN users o ON o.id = q.owner_id WHERE q.id = ?`).bind(id).first<RefundRow>();
}
/** How long a refund takes to show up, said the same way everywhere (the confirmation, the emails, the policy). */
export const REFUND_TIMELINE = 'It usually takes 5 to 10 business days to show up on your statement, depending on your bank.';

async function simpleMail(env: Env, to: string, name: string, subject: string, lines: string[], link: { href: string; label: string }, priority: MailPriority = 'txn'): Promise<boolean> {
  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  return sendMail(env, {
    to, subject: `${brand}: ${subject}`,
    text: [`Hi ${name},`, ...lines, `${link.label}: ${link.href}`, `— ${brand}`].join('\n\n'),
    html: `<p>Hi ${esc(name)},</p>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<p><a href="${esc(link.href)}">${esc(link.label)}</a></p><p>— ${esc(brand)}</p>`,
  }, { priority });
}

/** Tells a buyer their refund request reached the platform and waits for a decision. */
export async function refundReceivedMail(env: Env, id: string, origin?: string): Promise<boolean> {
  const r = await refundRow(env, id);
  if (!mailable(r?.buyer_email)) return false;
  return simpleMail(env, r.buyer_email, r.buyer_name || '', `we received your refund request for ${r.title}`,
    [`We received your request to refund ${r.title} (${gbp(r.price_cents)}). The platform reviews it, usually within 2 business days, and emails you the decision. You can keep playing meanwhile.`],
    { href: `${origin || originOf(env)}/purchases`, label: 'See your purchases' });
}

/** Tells a buyer (or gift payer/recipient on a removal takedown) their refund outcome, or delegates creator notice. */
export async function refundDecidedMail(env: Env, id: string, origin?: string, target: 'buyer' | 'payer' | 'creator' = 'buyer'): Promise<boolean> {
  if (target === 'creator') return saleRefundedMail(env, id, origin);
  const r = await refundRow(env, id);
  if (!r || (r.status !== 'refunded' && r.status !== 'denied')) return false;
  if (r.gifted_by && r.origin === 'removal' && r.status === 'refunded') {
    if (target === 'payer') {
      if (!mailable(r.payer_email)) return false;
      return simpleMail(env, r.payer_email, r.payer_name || '', `${gbp(r.price_cents)} for your gift of ${r.title} is on its way back`,
        [`We removed ${r.title} from the platform for violating platform rules, so we refunded your gift payment of ${gbp(r.price_cents)} in full to the card or account you paid with. ${REFUND_TIMELINE}`, 'The game has also been removed from the recipient\'s library.'],
        { href: `${origin || originOf(env)}/gifts`, label: 'See your gifts' });
    }
    if (!mailable(r.buyer_email)) return false;
    return simpleMail(env, r.buyer_email, r.buyer_name || '', `${r.title} was removed from your library`,
      [`${r.title} was removed from the platform for breaking the rules, so it has been removed from your library.`, 'The gift purchaser has been refunded in full. Your saves are kept.'],
      { href: `${origin || originOf(env)}/library`, label: 'See your library' });
  }
  if (target === 'payer' || !mailable(r.buyer_email)) return false;
  const ok = r.status === 'refunded';
  return simpleMail(env, r.buyer_email, r.buyer_name || '', ok ? `${gbp(r.price_cents)} for ${r.title} is on its way back` : `your refund request for ${r.title}`,
    ok ? [`We refunded ${r.title}: ${gbp(r.price_cents)} goes back to the card or account you paid with. ${REFUND_TIMELINE}`, 'The game has left your library. Your saves are kept in case you buy it again; a game bought again after a refund cannot be refunded a second time.']
      : [`We looked at your request to refund ${r.title} and could not refund it under the refund policy.${r.decision_note ? ` ${r.decision_note}` : ''}`, 'The game stays in your library. If you think this is wrong, reply to this email.'],
    { href: `${origin || originOf(env)}/purchases`, label: 'See your purchases' });
}

/** Tells a creator a sale of their game was refunded, and that their share of it comes off their earnings. */
export async function saleRefundedMail(env: Env, id: string, origin?: string): Promise<boolean> {
  const r = await refundRow(env, id);
  if (!mailable(r?.creator_email) || r.status !== 'refunded') return false;
  const fee = r.platform_fee_cents || 0;
  const lines = [`A sale of ${r.title} (${gbp(r.price_cents)}) was refunded to its buyer through the original payment. Your share of that sale is taken back from your earnings; no payment fee is charged to you for the refund. The console's Sales page shows the details.`];
  return simpleMail(env, r.creator_email, r.creator_name || '', `a sale of ${r.title} was refunded`, lines, { href: `${origin || creatorOriginOf(env)}/console/earnings`, label: 'See your Sales page' });
}

/** Tells the admins that a Stripe refund failed (payments v7.3 §6): the sale was given back to the buyer's library and
 *  the creator's earnings, and Admin, Money lists the failure until someone resolves it. */
export async function refundFailedMail(env: Env, origin?: string): Promise<number> {
  const rows = (await env.DB.prepare('SELECT r.id, r.amount, r.failure_reason, r.payment_intent FROM stripe_refunds r WHERE r.failed_at IS NOT NULL AND r.resolved_at IS NULL ORDER BY r.failed_at DESC LIMIT 20').all<{ id: string; amount: number; failure_reason: string | null; payment_intent: string }>()).results;
  if (!rows.length) return 0;
  const admins = (await env.DB.prepare("SELECT email, name FROM users WHERE role = 'admin' AND status = 'active' LIMIT 20").all<{ email: string; name: string | null }>()).results;
  const lines = [`${rows.length} Stripe refund${rows.length > 1 ? 's' : ''} failed and need${rows.length > 1 ? '' : 's'} a look. The buyer keeps the game and the sale counts again until the money goes back.`,
    ...rows.map((r) => `${r.id} (${r.payment_intent}): ${gbp(r.amount)}, ${r.failure_reason || 'failed'}`)];
  let n = 0;
  for (const a of admins) if (await simpleMail(env, a.email, a.name || '', 'a refund failed', lines, { href: `${origin || env.ADMIN_ORIGIN || originOf(env).replace('://', '://admin.')}/money`, label: 'Open Admin, Money' }, 'admin')) n++;
  return n;
}

/** Tells each creator who sells, or has earnings, about a scheduled commission change (payments v7.3 §5: at least 30
 *  days' notice, by email and in the console). Orders placed before the date keep their rate. */
export async function commissionChangeMail(env: Env, origin?: string): Promise<number> {
  const s = await getSettings(env, true), on = String(s.commission_change_on || '');
  if (!on) return 0;
  const rows = (await env.DB.prepare(`SELECT DISTINCT u.email, u.name FROM users u WHERE u.email IS NOT NULL AND (
      EXISTS (SELECT 1 FROM projects p WHERE p.owner_id = u.id AND (p.price_cents > 0 OR p.skill_price_cents > 0))
      OR EXISTS (SELECT 1 FROM creator_ledger l WHERE l.user_id = u.id))`).all<{ email: string; name: string }>()).results;
  let n = 0;
  for (const r of rows) {
    if (await simpleMail(env, r.email, r.name || '', `the platform commission changes on ${on}`, [
      `From ${on} (UTC), new orders for your games and build skills use a platform commission of ${s.platform_fee_percent_next}% (${s.platform_fee_open_percent_next}% for games that share their build skill for free, ${s.skill_fee_percent_next}% on paid build skill sales). Until then it stays ${s.platform_fee_percent}% (${s.platform_fee_open_percent}%, ${s.skill_fee_percent}% on skills).`,
      'Orders placed before that date, and the earnings you already have, keep their original rate. Payment and payout fees are still included in the commission. If you do not want to sell at the new rate, you can stop selling before it applies.',
    ], { href: `${origin || originOf(env)}/console/earnings`, label: 'See your earnings' }, 'bulk')) n++;
  }
  return n;
}

const PAYOUT_ACTIONS: Record<string, string> = {
  account_changed: 'Your payout account was changed. For your safety, withdrawals use the new account only from {until} UTC. If you did not make this change, contact support at once.',
  payout_review_pending: 'Your withdrawal is waiting for your identity and tax checks. Please complete them by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  agreement_required: 'Your withdrawal is waiting for you to accept the current creator agreement and payout policy. Please accept them by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  payout_profile_required: 'Your withdrawal is waiting for your payout details. Please add them by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  payout_ineligible: 'Your withdrawal cannot be sent because your payout checks did not pass. Contact support by {until} UTC; otherwise the withdrawal is cancelled and its amount returned to your available earnings.',
  quote_changed: 'The exchange rate moved, so your withdrawal would now arrive as less than the amount you authorised. Please confirm the new amount by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  recipient_changed: 'Your payout account changed after you authorised a withdrawal, so it was not sent. Ask for a new withdrawal, or it is cancelled on {until} UTC and its amount returned to your available earnings.',
  recipient_invalid: 'We could not use your payout account details. Please correct them by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  security_action: 'Your withdrawal needs a security step before it can be sent. Please complete it by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  tax_form_expired: 'Your tax form has expired, so withdrawals are paused. Please send a new form by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  identity_check: 'Your withdrawal is waiting for an identity check (a document and a selfie). Please complete it by {until} UTC, or the withdrawal is cancelled and its amount returned to your available earnings.',
  tax_renewal: 'Your tax form expires on {until} UTC. Please send a new one before then: from that date withdrawals are paused until a valid form is on file.',
  currency_closed: 'Payouts in your payout currency are no longer available, so your withdrawal was cancelled and its amount returned to your available earnings. Choose another payout currency, then request the withdrawal again.',
  email_changed: 'The sign-in email of your account was changed. For your safety, withdrawals wait until {until} UTC. If you did not make this change, contact support at once.',
};
const PAYOUT_SUBJECTS: Record<string, string> = {
  account_changed: 'your payout account was changed', tax_renewal: 'your tax form expires soon', email_changed: 'withdrawals wait after your email change', currency_closed: 'your withdrawal was cancelled',
};

/** Tells a creator about a step they need to take for a withdrawal, or that their payout account changed (v7.3 §7). */
export async function payoutActionMail(env: Env, userId: string, reason: string, v: { until: number; to?: string }, origin?: string): Promise<boolean> {
  const text = PAYOUT_ACTIONS[reason];
  const u = text ? await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(userId).first<{ email: string | null; name: string | null }>() : null;
  if (!u?.email) return false;
  const until = new Date(v.until).toISOString().slice(0, 16).replace('T', ' ');
  return simpleMail(env, v.to || u.email, u.name || '', PAYOUT_SUBJECTS[reason] || 'your withdrawal needs a step from you',
    [text.replace('{until}', until)], { href: `${origin || originOf(env)}/console/earnings`, label: 'Open your earnings' });
}

/** Tells the admins that the oldest eligible withdrawal has waited for cash longer than the alert threshold (v7.5 §7): the
 *  Wise GBP balance needs a top-up. The queue is never reordered. */
export async function payoutWaitMail(env: Env, p: { id: string; amount_pence: number; since: number; days: number }, origin?: string): Promise<number> {
  const admins = (await env.DB.prepare("SELECT email, name FROM users WHERE role = 'admin' AND status = 'active' LIMIT 20").all<{ email: string; name: string | null }>()).results;
  const lines = [`The oldest withdrawal waiting to be funded (${p.id}, ${gbp(p.amount_pence)}) has waited ${p.days} business days for cash since ${new Date(p.since).toISOString().slice(0, 10)}.`,
    'Top up the Wise GBP balance above the reserve floor. Later withdrawals wait behind it; the queue is not reordered.'];
  let n = 0;
  for (const a of admins) if (await simpleMail(env, a.email, a.name || '', 'a withdrawal is waiting for cash', lines, { href: `${origin || env.ADMIN_ORIGIN || originOf(env).replace('://', '://admin.')}/money`, label: 'Open Admin, Money' }, 'admin')) n++;
  return n;
}

/** Tells the admins about a money event that needs a person (2026-12-12 payments review): a second or partial dispute, a
 *  prevented dispute, a checkout paid at another amount than its order, a returned withdrawal that came back short. The
 *  admin backend may name vendors. Best effort: the event itself is already recorded. */
export async function moneyAlertMail(env: Env, subject: string, lines: string[], origin?: string): Promise<number> {
  console.warn('money alert', subject, lines.join(' | '));
  const admins = (await env.DB.prepare("SELECT email, name FROM users WHERE role = 'admin' AND status = 'active' LIMIT 20").all<{ email: string; name: string | null }>()).results;
  let n = 0;
  for (const a of admins) if (await simpleMail(env, a.email, a.name || '', subject, lines, { href: `${origin || env.ADMIN_ORIGIN || originOf(env).replace('://', '://admin.')}/money`, label: 'Open Admin, Money' }, 'admin').catch(() => false)) n++;
  return n;
}

// ---- creator risk model (src/risk.ts): what a creator is told. Never the detection details, never a vendor name ------
const RISK_REASONS: Record<string, string> = {
  unauthorised: 'Several recent payments were reported as unauthorised.',
  connected: 'Some recent sales appear to come from accounts connected to yours.',
  closed: 'Your payout details match an account we closed.',
  review: 'Some recent activity on your account needs a check.',
};
/** Tells a creator their withdrawals are paused while sales are checked (L3), that the check ended, or that their request
 *  for a review arrived. */
export async function riskCreatorMail(env: Env, userId: string, kind: 'paused' | 'cleared' | 'appeal', v: { reason?: string; until?: number | null } = {}, origin?: string): Promise<boolean> {
  const u = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(userId).first<{ email: string | null; name: string | null }>();
  if (!u?.email) return false;
  const by = v.until ? new Date(v.until).toISOString().slice(0, 10) : null;
  const [subject, lines] = kind === 'paused'
    ? ['withdrawals are paused while we check some sales', ["We've paused withdrawals while we check some recent sales on your account. Your games stay on sale and your earnings keep adding up.",
        RISK_REASONS[v.reason || 'review'] || RISK_REASONS.review, by ? `We'll finish by ${by}.` : "We'll finish as soon as we can.", 'If you can tell us more about these sales, open your earnings and send us a note.']]
    : kind === 'cleared' ? ['withdrawals are open again', ['Thanks for your patience. Everything is in order and withdrawals are open again.']]
    : ['we received your request for a review', ['Thanks. We received your request for a review and will answer within 5 business days.', 'Your games stay on sale while we look.']];
  return simpleMail(env, u.email, u.name || '', subject, lines, { href: `${origin || originOf(env)}/console/earnings`, label: 'Open your earnings' }).catch(() => false);
}

/** "Was this you?" (account safety track, risk model §8.4): to the address on file and to any earlier one. */
export async function safetyCheckMail(env: Env, userId: string, earlier: string[] = [], origin?: string): Promise<number> {
  const u = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(userId).first<{ email: string | null; name: string | null }>();
  const to = [...new Set([u?.email, ...earlier].filter(Boolean) as string[])];
  let n = 0;
  for (const a of to) if (await simpleMail(env, a, u?.name || '', 'was this you?', ['Your account\'s sign-in details and payout account were changed from a new device. Was this you?',
    'Open your earnings and answer. Until you do, withdrawals not yet sent wait. If it was not you, choose "No, it wasn\'t me": we lock your payout details and sign out every other device.'],
    { href: `${origin || originOf(env)}/console/earnings`, label: 'Open your earnings' }, 'security').catch(() => false)) n++;
  return n;
}

// ---- requests to move a game to the main store (src/shelf-requests.ts) ---------------------------------------------
/** Tells the admins a creator asked for their game to move from the New shelf to the main store. */
export async function shelfRequestAdminMail(env: Env, r: { title: string; slug: string; author: string; note: string }, origin?: string): Promise<number> {
  const admins = (await env.DB.prepare("SELECT email, name FROM users WHERE role = 'admin' AND status = 'active' LIMIT 20").all<{ email: string; name: string | null }>()).results;
  const lines = [`${r.author} asks for ${r.title} (/g/${r.slug}) to move from the New shelf to the main store.`, `Their note: ${r.note}`, 'Approve it to move the game now, or decline it with a reason the creator will see.'];
  let n = 0;
  for (const a of admins) if (await simpleMail(env, a.email, a.name || '', `${r.title} asks to join the main store`, lines, { href: `${origin || env.ADMIN_ORIGIN || originOf(env).replace('://', '://admin.')}/games`, label: 'Open Admin, Games' }, 'admin').catch(() => false)) n++;
  return n;
}

/** A player reported a game for phishing or malware (audit R19 re-review): the first such report on a version reaches the
 *  admins at once, for a quick protective review, instead of waiting for enough reports to hide it. */
export async function severeReportAdminMail(env: Env, r: { title: string; slug: string; reason: string; version: number | null }, origin?: string): Promise<number> {
  const admins = (await env.DB.prepare("SELECT email, name FROM users WHERE role = 'admin' AND status = 'active' LIMIT 20").all<{ email: string; name: string | null }>()).results;
  const what = r.reason === 'phishing' ? 'phishing (asking for passwords or payment details)' : 'malicious code';
  const lines = [`A player reported ${r.title} (/g/${r.slug}${r.version ? `, version ${r.version}` : ''}) for ${what}.`, 'One report is enough to look now: check the game, then hide it, take it offline, or dismiss the report.'];
  let n = 0;
  for (const a of admins) if (await simpleMail(env, a.email, a.name || '', `Urgent report: ${r.title}`, lines, { href: `${origin || env.ADMIN_ORIGIN || originOf(env).replace('://', '://admin.')}/games`, label: 'Open Admin, Games' }, 'admin').catch(() => false)) n++;
  return n;
}

/** Tells the creator what the admins decided about their request. */
export async function shelfRequestDecidedMail(env: Env, pid: string, approved: boolean, answer: string | null): Promise<boolean> {
  const r = await env.DB.prepare('SELECT p.id, p.title, u.email, u.name FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id = ?').bind(pid).first<{ id: string; title: string; email: string | null; name: string | null }>();
  if (!r?.email) return false;
  const lines = approved
    ? [`${r.title} is now on the main store: its lists, shelves and picks show it.`, ...(answer ? [`The platform's note: ${answer}`] : [])]
    : [`Your request to move ${r.title} to the main store was declined.`, ...(answer ? [`Why: ${answer}`] : []), 'It stays on the New shelf and still moves by itself once players stick with it.'];
  return simpleMail(env, r.email, r.name || '', approved ? `${r.title} is on the main store` : `your request for ${r.title} was declined`, lines, { href: `${creatorOriginOf(env)}/console/p/${r.id}`, label: 'Open the game in your console' });
}

/** A final settlement link (src/settlement.ts): sent only to the email the account had when the settlement started, so a
 *  creator who can no longer sign in can confirm who they are and authorise the payment to their linked payout account. */
export async function settlementLinkMail(env: Env, to: string, name: string, token: string, v: { until: number; first: boolean; account: string }): Promise<boolean> {
  const until = new Date(v.until).toISOString().slice(0, 16).replace('T', ' ');
  return simpleMail(env, to, name, v.first ? 'your final earnings settlement' : 'more of your final settlement is ready', [
    v.first ? 'Your creator account or agreement has ended, and we owe you earnings. You do not need to sign in to receive them.' : 'Another part of your final settlement can now be paid.',
    `Open the link below to see what is paid now and what follows later, and to authorise the payment to your linked payout account (${v.account}). Payments go only to that account; it cannot be changed during the settlement.`,
    `The link works once, until ${until} UTC. If you did not expect this email, you can ignore it.`,
  ], { href: `${creatorOriginOf(env)}/settle/${token}`, label: 'Open your settlement' });
}

/** Tells a project's owner that a team member prepared a change to their payout or tax details: nothing changes until
 *  they confirm it on their earnings page (src/payout-delegation.ts). */
export async function payoutChangeMail(env: Env, ownerId: string, by: string, project: string, what: string): Promise<boolean> {
  const u = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(ownerId).first<{ email: string | null; name: string | null }>();
  if (!u?.email) return false;
  return simpleMail(env, u.email, u.name || '', 'a change to your payout details is waiting for you', [
    `${by}, a member of your team on ${project}, prepared a change to your payout details: ${what}.`,
    'Nothing changes until you confirm it. If you did not expect this, reject it and check who has finance access on the project. The request lapses after 7 days.',
  ], { href: `${creatorOriginOf(env)}/console/earnings`, label: 'Review the change' });
}

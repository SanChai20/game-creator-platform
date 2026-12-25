// Email to users through Cloudflare Email Service (the EMAIL send_email binding). Sending needs the site's domain onboarded
// as a sending domain (Dashboard: Compute > Email Service > Email Sending). Without the binding or the domain, email is
// skipped or fails quietly for courtesy emails (refunds). Signing up and signing in are emailed too
// (src/auth-mail.ts), so there a failed send is reported to the person instead of passed over.
import type { Env } from './env';
import { canonicalEmailKey } from './email-auth';
import { getSettings } from './settings';
import { resolveSiteOrigins } from './sites';
import { hmacHex, now, parseJson, rid } from './util';
import { money } from './money';
import { recordAlert } from './admin-inbox';
import { OPERATOR } from './contracts/game';
import type {} from './sandbox/stage';

export interface Mail { to: string; subject: string; text: string; html: string; replyTo?: string; headers?: Record<string, string> }
export type MailPriority = 'auth' | 'security' | 'txn' | 'admin' | 'bulk';
export type OutboxPriority = 0 | 1 | 2 | 3;
export interface EnqueueMailInput extends Mail {
  kind: string;
  priority?: OutboxPriority;
  dedupeKey?: string;
  cooldownMs?: number;
}
export type AdminAlertCategory = 'money' | 'security' | 'safety' | 'ai' | 'legal' | 'support';
export interface NotifyAdminsOpts {
  category: AdminAlertCategory;
  subject: string;
  lines: string[];
  dedupeKey?: string;
  cooldownMs?: number;
  link?: string | { href: string; label: string };
  kind?: string;
  immediate?: boolean;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const oneLine = (s: unknown, max = 200) => String(s ?? '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const gbp = (pence: number) => `£${(pence / 100).toFixed(2)}`;   // GBP (src/money.ts)
const originOf = (env: Env) => env.PUBLIC_ORIGIN || 'https://hearthcade.com';
const creatorOriginOf = (env: Env) => resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: originOf(env) }, new URL(originOf(env))).creator;
const adminOriginOf = (env: Env, origin?: string) => origin || env.ADMIN_ORIGIN || resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: originOf(env) }, new URL(originOf(env))).admin;

/** Signed 1-click emergency-stop signature over safety_checks.id + user_id (verified in /api/safety/emergency). */
export async function safetyEmergencySig(env: Pick<Env, 'SESSION_SECRET'>, checkId: string, userId: string): Promise<string> {
  return hmacHex(String(env.SESSION_SECRET || ''), `safety-emergency:${checkId}:${userId}`);
}
/** Signs the "Yes, it was me" link, sent only to the address the account had before the changes (src/safety.ts). */
export async function safetyYesSig(env: Pick<Env, 'SESSION_SECRET'>, checkId: string, userId: string): Promise<string> {
  return hmacHex(String(env.SESSION_SECRET || ''), `safety-yes:${checkId}:${userId}`);
}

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
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') return false;
  const domain = to.slice(to.lastIndexOf('@') + 1).toLowerCase();
  return domain === 'invalid' || domain.endsWith('.invalid')
    || domain === 'example' || domain.endsWith('.example')
    || domain === 'localhost' || domain.endsWith('.localhost');
}

function cleanReplyTo(raw: unknown): string | undefined {
  if (!raw) return undefined;
  const cleaned = oneLine(raw, 254);
  return BAD_EMAIL_RE.test(cleaned) ? cleaned : undefined;
}

function cleanHeaders(raw: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = oneLine(k, 80);
    if (!key || !/^[A-Za-z0-9-]+$/.test(key)) continue;
    const lower = key.toLowerCase();
    if (lower === 'from' || lower === 'to' || lower === 'cc' || lower === 'bcc' || lower === 'subject' || lower === 'reply-to') continue;
    const val = oneLine(v, 500);
    if (val) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

async function isSuppressed(env: Env, canon: string, t: number): Promise<boolean> {
  if (!env.DB) return false;
  const row = await env.DB.prepare('SELECT 1 FROM rate_limits WHERE k = ? AND reset_at > ?')
    .bind(`suppressed:${canon}`, t).first().catch(() => null);
  return !!row;
}

async function recordSuppressed(env: Env, canon: string, t: number): Promise<void> {
  if (!env.DB) return;
  await env.DB.prepare(
    `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 0, ?2)
     ON CONFLICT(k) DO UPDATE SET reset_at = ?2`
  ).bind(`suppressed:${canon}`, t + SUPPRESSED_TTL_S * 1000).run().catch(() => null);
}

/**
 * The daily mail allowances (sanchai, 2026-12-19; review 2026-12-19 E1). Ordinary mail (notices, receipts, support,
 * bulk) shares `MAIL_DAILY_LIMIT` (1000 when unset), with bulk shed from 70%. Sign-in and sign-up codes, security mail
 * and the money and security alerts to admins are counted in an allowance of their own (`maildaily:reserved:<day>`)
 * that the ordinary limit never stops; it has a hard stop only when `MAIL_RESERVED_DAILY_LIMIT` is set.
 */
function dailyQuotaInfo(env: Env, t: number) {
  const day = new Date(t).toISOString().slice(0, 10);
  const dailyKey = `maildaily:${day}`;
  const reservedKey = `maildaily:reserved:${day}`;
  const dailyLimit = Math.max(1, Number((env as any).MAIL_DAILY_LIMIT || 0) || 1000);
  const reservedLimit = Math.max(0, Number((env as any).MAIL_RESERVED_DAILY_LIMIT || 0) || 0) || Infinity;
  const d = new Date(t);
  const dayEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return { day, dailyKey, dailyLimit, reservedKey, reservedLimit, dayEnd };
}

/** Mail that the ordinary daily limit never stops: codes, security mail, and money and security alerts. */
const reservedPriority = (p: MailPriority) => p === 'auth' || p === 'security' || p === 'admin';
const reservedOutbox = (p: number) => p === 0;

/**
 * Tells admins once a day when ordinary mail reaches 70% and 100% of its daily limit. The alert is a security alert, so it
 * goes out through the reserved allowance even when ordinary mail has stopped.
 */
async function quotaAlert(env: Env, count: number, q: ReturnType<typeof dailyQuotaInfo>): Promise<void> {
  if (!env.DB) return;
  const level = count >= q.dailyLimit ? 100 : count >= q.dailyLimit * 0.7 ? 70 : 0;
  if (!level) return;
  for (const at of level === 100 ? [70, 100] : [70]) {
    const once = await env.DB.prepare('INSERT INTO rate_limits (k, n, reset_at) VALUES (?, 1, ?) ON CONFLICT(k) DO NOTHING')
      .bind(`mailquota:${q.day}:${at}`, q.dayEnd).run().catch(() => null);
    if (!once?.meta?.changes) continue;
    await notifyAdmins(env, {
      category: 'security',
      kind: 'mail_quota_alert',
      subject: at === 100 ? 'Ordinary email has reached its daily limit' : 'Ordinary email is at 70% of its daily limit',
      lines: [
        `${count} of ${q.dailyLimit} ordinary emails have gone out today (UTC).`,
        at === 100
          ? 'Ordinary email is held until the day ends. Sign-in codes, security mail and money alerts still go out.'
          : 'Bulk email is held from now until the day ends. Everything else still goes out.',
      ],
      link: { href: `${adminOriginOf(env)}/`, label: 'Open Admin' },
      dedupeKey: `mail_quota:${q.day}:${at}`,
      immediate: false,
    }).catch(() => 0);
  }
}

async function readDailyCount(env: Env, dailyKey: string, t: number): Promise<number> {
  if (!env.DB) return 0;
  const row = await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ? AND reset_at > ?')
    .bind(dailyKey, t).first<{ n: number }>().catch(() => null);
  return Number(row?.n || 0);
}

async function bumpDailyCount(env: Env, dailyKey: string, dayEnd: number, t: number): Promise<void> {
  if (!env.DB) return;
  await env.DB.prepare(
    `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET n = CASE WHEN reset_at <= ?3 THEN 1 ELSE n + 1 END, reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END`
  ).bind(dailyKey, dayEnd, t).run().catch(() => null);
}

async function sendDirect(env: Env, m: Mail, brand: string): Promise<void> {
  if (devMailOn(env)) {
    devOutbox.push({ ...m, at: Date.now() });
    if (devOutbox.length > 200) devOutbox.shift();
    console.log(`[dev mail] to ${m.to}: ${m.subject}`);
    return;
  }
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    await (await import('./sandbox/mocks')).mockSandboxSendEmail(env, m, brand);
    return;
  }
  const host = new URL(originOf(env)).hostname.replace(/^www\./, '');
  await env.EMAIL!.send({
    from: { email: `notifications@${host}`, name: brand },
    to: m.to,
    subject: m.subject,
    text: m.text,
    html: m.html,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
  });
}

export async function sendMail(env: Env, input: Mail, opts?: { priority?: MailPriority }): Promise<boolean> {
  const to = String(input.to || '').trim();
  if (isBlockedAddress(to)) return false;
  const priority: MailPriority = opts?.priority || 'txn';
  const canon = canonicalEmailKey(to);
  const t = now();
  if (await isSuppressed(env, canon, t)) return false;
  const mailAvailable = devMailOn(env) || !!env.EMAIL || (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox');
  if (!mailAvailable) return false;
  const q = dailyQuotaInfo(env, t);
  const reserved = reservedPriority(priority);
  const countKey = reserved ? q.reservedKey : q.dailyKey;
  if (env.DB) {
    const cur = await readDailyCount(env, countKey, t);
    if (reserved) {
      if (cur >= q.reservedLimit) return false;
    } else {
      if (cur >= q.dailyLimit) { await quotaAlert(env, cur, q); return false; }
      if (priority === 'bulk' && cur >= q.dailyLimit * 0.7) return false;
    }
  }
  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  const subject = oneLine(input.subject, 200);
  const replyTo = cleanReplyTo(input.replyTo);
  const headers = cleanHeaders(input.headers);
  const m: Mail = {
    to, subject, text: input.text, html: withMark(env, input.html, brand),
    ...(replyTo ? { replyTo } : {}),
    ...(headers ? { headers } : {}),
  };
  try {
    await sendDirect(env, m, brand);
    await bumpDailyCount(env, countKey, q.dayEnd, t);
    if (!reserved) await quotaAlert(env, await readDailyCount(env, q.dailyKey, t), q);
    return true;
  } catch (e) {
    const msg = String((e as Error)?.message || e || '');
    if (/E_RECIPIENT_SUPPRESSED|permanent_bounce|suppressed/i.test(msg)) {
      await recordSuppressed(env, canon, now());
    }
    console.error('email not sent:', m.subject, msg);
    return false;
  }
}

interface OutboxRow {
  id: string; kind: string; recipient: string; canon_email: string; priority: number;
  dedupe_key: string | null; subject: string; text: string; html: string;
  reply_to: string | null; headers_json: string | null;
  status: string; attempts: number; next_at: number; created_at: number;
}

const MAX_OUTBOX_ATTEMPTS = 8;
const MAX_BACKOFF_MS = 6 * 3600_000;
/**
 * How long a claimed row may stay in 'sending' before a later drain takes it back (review 2026-12-19 E5). A claim sets
 * `next_at` to the claim time plus this, so a row whose send never finished (a hung send, a job past its timeout, a
 * worker recycled mid-send, a failed status write) goes back to 'pending' with one more attempt, and after
 * MAX_OUTBOX_ATTEMPTS it is dead-lettered and admins are told. A send that went out but whose 'sent' write was lost may
 * go out once more: an extra mail is better than a lost one, and dedupe keys still coalesce at enqueue.
 */
export const OUTBOX_LEASE_MS = 10 * 60_000;

/** Takes back rows stuck in 'sending' past their lease: pending again with one more attempt, or dead after the last. */
async function reclaimStuckOutbox(env: Env, t: number): Promise<number> {
  const dead = await env.DB.prepare(
    "UPDATE email_outbox SET status = 'dead', attempts = attempts + 1, error = 'stuck in sending' WHERE status = 'sending' AND next_at <= ? AND attempts + 1 >= ?",
  ).bind(t, MAX_OUTBOX_ATTEMPTS).run().catch(() => null);
  const back = await env.DB.prepare(
    "UPDATE email_outbox SET status = 'pending', attempts = attempts + 1, next_at = ?, error = 'stuck in sending' WHERE status = 'sending' AND next_at <= ?",
  ).bind(t, t).run().catch(() => null);
  const nDead = Number(dead?.meta?.changes || 0);
  if (nDead > 0) {
    await notifyAdmins(env, {
      category: 'money',
      kind: 'outbox_dead_alert',
      subject: 'Email delivery dead-lettered',
      lines: [`${nDead} outbox item(s) stayed in sending through ${MAX_OUTBOX_ATTEMPTS} attempts and were marked dead.`],
      link: { href: `${adminOriginOf(env)}/`, label: 'Open Admin' },
      dedupeKey: 'outbox_dead:stuck',
      cooldownMs: 24 * 3600_000,
      immediate: false,
    }).catch(() => 0);
  }
  return nDead + Number(back?.meta?.changes || 0);
}

async function enqueueMailRow(env: Env, input: EnqueueMailInput): Promise<{ status: 'queued' | 'deduped' | 'skipped'; id?: string }> {
  const to = String(input.to || '').trim();
  if (isBlockedAddress(to)) return { status: 'skipped' };
  if (!env.DB) return { status: 'skipped' };
  const canon = canonicalEmailKey(to);
  const t = now();
  if (await isSuppressed(env, canon, t)) return { status: 'skipped' };

  if (input.dedupeKey) {
    const cd = input.cooldownMs;
    if (cd !== undefined && cd > 0) {
      const dup = await env.DB.prepare('SELECT 1 FROM email_outbox WHERE dedupe_key = ? AND created_at > ? LIMIT 1')
        .bind(input.dedupeKey, t - cd).first().catch(() => null);
      if (dup) return { status: 'deduped' };
    } else if (cd === undefined) {
      const dup = await env.DB.prepare('SELECT 1 FROM email_outbox WHERE dedupe_key = ? LIMIT 1')
        .bind(input.dedupeKey).first().catch(() => null);
      if (dup) return { status: 'deduped' };
    }
  }

  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  const subject = oneLine(input.subject, 200);
  const replyTo = cleanReplyTo(input.replyTo);
  const headers = cleanHeaders(input.headers);
  const html = withMark(env, input.html, brand);
  const priority: OutboxPriority = (input.priority === 0 || input.priority === 1 || input.priority === 2 || input.priority === 3) ? input.priority : 2;
  const id = 'em_' + rid(16);

  await env.DB.prepare(
    `INSERT INTO email_outbox (id, kind, recipient, canon_email, priority, dedupe_key, subject, text, html, reply_to, headers_json, status, attempts, next_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`
  ).bind(
    id, input.kind, to, canon, priority, input.dedupeKey || null,
    subject, input.text, html, replyTo || null, headers ? JSON.stringify(headers) : null, t, t,
  ).run();

  return { status: 'queued', id };
}

/** Enqueues an email in email_outbox with .invalid/suppressed guards and optional dedupeKey coalescing. */
export async function enqueueMail(env: Env, input: EnqueueMailInput): Promise<'queued' | 'deduped' | 'skipped'> {
  return (await enqueueMailRow(env, input)).status;
}

async function processOutboxRows(env: Env, rows: OutboxRow[], t: number): Promise<{ sent: number; retried: number; dead: number }> {
  const out = { sent: 0, retried: 0, dead: 0 };
  if (!rows.length || !env.DB) return out;
  if (!devMailOn(env) && !env.EMAIL && !(typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')) return out;

  const q = dailyQuotaInfo(env, t);
  const { dailyKey, dailyLimit, dayEnd } = q;
  let curDaily = await readDailyCount(env, dailyKey, t);
  let curReserved = await readDailyCount(env, q.reservedKey, t);
  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  let alertedFull = false;

  for (const row of rows) {
    const reserved = reservedOutbox(Number(row.priority));
    if (reserved ? curReserved >= q.reservedLimit : curDaily >= dailyLimit) {
      // ordinary mail waits for tomorrow; money and security alerts keep their own allowance (E1)
      if (!reserved && !alertedFull) { alertedFull = true; await quotaAlert(env, curDaily, q); }
      continue;
    }
    const claimAt = now();
    const rowAttempts = Number(row.attempts || 0);
    if (row.priority === 3 && curDaily >= dailyLimit * 0.7) {
      await env.DB.prepare("UPDATE email_outbox SET next_at = ? WHERE id = ? AND status = 'pending' AND next_at <= ? AND attempts = ?")
        .bind(dayEnd, row.id, claimAt, rowAttempts).run();
      continue;
    }

    const claimed = await env.DB.prepare("UPDATE email_outbox SET status = 'sending', next_at = ? WHERE id = ? AND status = 'pending' AND next_at <= ? AND attempts = ?")
      .bind(claimAt + OUTBOX_LEASE_MS, row.id, claimAt, rowAttempts).run();
    if (!claimed.meta.changes) continue;

    const sendAt = now();
    if (isBlockedAddress(row.recipient) || await isSuppressed(env, row.canon_email, sendAt)) {
      await env.DB.prepare("UPDATE email_outbox SET status = 'dead', error = 'suppressed' WHERE id = ? AND status = 'sending'").bind(row.id).run();
      out.dead++;
      continue;
    }

    const replyTo = cleanReplyTo(row.reply_to);
    const headers = cleanHeaders(parseJson<Record<string, string> | undefined>(row.headers_json, undefined));
    const m: Mail = {
      to: row.recipient,
      subject: oneLine(row.subject, 200),
      text: row.text,
      html: row.html,
      ...(replyTo ? { replyTo } : {}),
      ...(headers ? { headers } : {}),
    };

    try {
      await sendDirect(env, m, brand);
      await env.DB.prepare("UPDATE email_outbox SET status = 'sent', sent_at = ?, error = NULL WHERE id = ? AND status = 'sending'").bind(sendAt, row.id).run();
      if (reserved) {
        await bumpDailyCount(env, q.reservedKey, dayEnd, sendAt);
        curReserved++;
      } else {
        await bumpDailyCount(env, dailyKey, dayEnd, sendAt);
        curDaily++;
        await quotaAlert(env, curDaily, q);
      }
      out.sent++;
    } catch (e) {
      const msg = String((e as Error)?.message || e || 'send failed').slice(0, 500);
      const nextAttempts = rowAttempts + 1;
      if (/E_RECIPIENT_SUPPRESSED|permanent_bounce|suppressed/i.test(msg)) {
        await recordSuppressed(env, row.canon_email, sendAt);
        await env.DB.prepare("UPDATE email_outbox SET status = 'dead', attempts = ?, error = ? WHERE id = ? AND status = 'sending'").bind(nextAttempts, msg, row.id).run();
        out.dead++;
        continue;
      }
      if (nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
        await env.DB.prepare("UPDATE email_outbox SET status = 'dead', attempts = ?, error = ? WHERE id = ? AND status = 'sending'").bind(nextAttempts, msg, row.id).run();
        out.dead++;
        if (row.kind !== 'outbox_dead_alert') {
          await notifyAdmins(env, {
            category: 'money',
            kind: 'outbox_dead_alert',
            subject: 'Email delivery dead-lettered',
            lines: [
              `Outbox item ${row.id} (${row.kind}) to ${row.recipient} failed after ${nextAttempts} attempts and was marked dead.`,
              `Subject: ${row.subject}`,
              `Last error: ${msg}`,
            ],
            link: { href: `${adminOriginOf(env)}/`, label: 'Open Admin' },
            dedupeKey: `outbox_dead:${row.id}`,
            cooldownMs: 24 * 3600_000,
            immediate: false,
          }).catch(() => 0);
        }
      } else {
        const delay = Math.min(MAX_BACKOFF_MS, 60_000 * (2 ** rowAttempts));
        await env.DB.prepare("UPDATE email_outbox SET status = 'pending', attempts = ?, next_at = ?, error = ? WHERE id = ? AND status = 'sending'")
          .bind(nextAttempts, sendAt + delay, msg, row.id).run();
        out.retried++;
      }
    }
  }
  return out;
}

/** Drains pending rows in email_outbox ordered by priority ASC, next_at ASC, created_at ASC. */
export async function drainOutbox(env: Env, max = 30): Promise<{ sent: number; retried: number; dead: number }> {
  if (!env.DB) return { sent: 0, retried: 0, dead: 0 };
  if (!devMailOn(env) && !env.EMAIL && !(typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')) return { sent: 0, retried: 0, dead: 0 };
  const t = now();
  await reclaimStuckOutbox(env, t);
  const limit = Math.max(1, Math.min(100, Math.floor(max)));
  const rows = (await env.DB.prepare(
    `SELECT id, kind, recipient, canon_email, priority, dedupe_key, subject, text, html, reply_to, headers_json, status, attempts, next_at, created_at
     FROM email_outbox
     WHERE status = 'pending' AND next_at <= ?
     ORDER BY priority ASC, next_at ASC, created_at ASC
     LIMIT ?`
  ).bind(t, limit).all<OutboxRow>()).results;
  return processOutboxRows(env, rows, t);
}

async function flushOutboxIds(env: Env, ids: string[]): Promise<void> {
  if (!ids.length || !env.DB) return;
  if (!devMailOn(env) && !env.EMAIL && !(typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')) return;
  const placeholders = ids.map(() => '?').join(',');
  const rows = (await env.DB.prepare(
    `SELECT id, kind, recipient, canon_email, priority, dedupe_key, subject, text, html, reply_to, headers_json, status, attempts, next_at, created_at
     FROM email_outbox WHERE id IN (${placeholders}) AND status = 'pending' ORDER BY priority ASC, created_at ASC`
  ).bind(...ids).all<OutboxRow>()).results;
  await processOutboxRows(env, rows, now());
}

function buildAdminBody(brand: string, lines: string[], link?: string | { href: string; label: string }) {
  const linkObj = typeof link === 'string' ? { href: link, label: 'Open in Admin' } : link;
  const text = [
    ...lines,
    ...(linkObj ? [`${linkObj.label}: ${linkObj.href}`] : []),
    `— ${brand}`,
  ].join('\n\n');
  const html = `${lines.map((l) => `<p style="white-space:pre-wrap">${esc(l)}</p>`).join('')}${linkObj ? `<p><a href="${esc(linkObj.href)}">${esc(linkObj.label)}</a></p>` : ''}<p>— ${esc(brand)}</p>`;
  return { text, html };
}

/** Sends an admin alert through email_outbox to deduplicated active admins, s.support_email, and (for 'legal') OPERATOR.legalEmail. */
export async function notifyAdmins(env: Env, opts: NotifyAdminsOpts): Promise<number> {
  // the admin console keeps every alert too, with an unread mark per admin (src/admin-inbox.ts)
  await recordAlert(env, { category: opts.category, kind: opts.kind || `admin_${opts.category}`, subject: opts.subject, lines: opts.lines, link: opts.link, dedupeKey: opts.dedupeKey, cooldownMs: opts.cooldownMs });
  const s = await getSettings(env).catch(() => null);
  const brand = s?.brand_name || 'HearthCade';
  const admins = env.DB
    ? (await env.DB.prepare("SELECT email FROM users WHERE role = 'admin' AND status = 'active' LIMIT 50").all<{ email: string }>().catch(() => ({ results: [] }))).results
    : [];
  const rawList: string[] = [
    ...(opts.category === 'legal' ? [OPERATOR.legalEmail] : []),
    ...(s?.support_email ? [String(s.support_email)] : []),
    ...admins.map((a) => a.email),
  ];
  const seen = new Set<string>();
  const recipients: { email: string; canon: string }[] = [];
  for (const raw of rawList) {
    const email = String(raw || '').trim();
    if (isBlockedAddress(email)) continue;
    const canon = canonicalEmailKey(email);
    if (!canon || seen.has(canon)) continue;
    seen.add(canon);
    recipients.push({ email, canon });
  }
  if (!recipients.length) return 0;

  const priority: OutboxPriority = (opts.category === 'money' || opts.category === 'security') ? 0 : 1;
  const kind = opts.kind || `admin_${opts.category}`;
  const { text, html } = buildAdminBody(brand, opts.lines, opts.link);
  const queuedIds: string[] = [];

  if (!env.DB) {
    let n = 0;
    for (const r of recipients) {
      if (await sendMail(env, { to: r.email, subject: opts.subject, text, html }, { priority: 'admin' }).catch(() => false)) n++;
    }
    return n;
  }

  for (const r of recipients) {
    const res = await enqueueMailRow(env, {
      kind,
      to: r.email,
      subject: opts.subject,
      text,
      html,
      priority,
      dedupeKey: opts.dedupeKey ? `${opts.dedupeKey}:${r.canon}` : undefined,
      cooldownMs: opts.cooldownMs,
    });
    if (res.status === 'queued' && res.id) queuedIds.push(res.id);
  }
  if (queuedIds.length && opts.immediate !== false) {
    await flushOutboxIds(env, queuedIds).catch(() => null);
  }
  return queuedIds.length;
}

async function alertActiveAdmins(env: Env, opts: { category: AdminAlertCategory; kind: string; subject: string; lines: string[]; link?: { href: string; label: string }; priority?: OutboxPriority }): Promise<number> {
  const admins = env.DB
    ? (await env.DB.prepare("SELECT email, name FROM users WHERE role = 'admin' AND status = 'active' LIMIT 20").all<{ email: string; name: string | null }>().catch(() => ({ results: [] }))).results
    : [];
  if (!admins.length) {
    return notifyAdmins(env, { category: opts.category, kind: opts.kind, subject: opts.subject, lines: opts.lines, link: opts.link });
  }
  await recordAlert(env, { category: opts.category, kind: opts.kind, subject: opts.subject, lines: opts.lines, link: opts.link });
  const s = await getSettings(env).catch(() => null);
  const brand = s?.brand_name || 'HearthCade';
  const priority: OutboxPriority = opts.priority ?? ((opts.category === 'money' || opts.category === 'security') ? 0 : 1);
  const seen = new Set<string>();
  const queuedIds: string[] = [];
  for (const a of admins) {
    const email = String(a.email || '').trim();
    if (isBlockedAddress(email)) continue;
    const canon = canonicalEmailKey(email);
    if (!canon || seen.has(canon)) continue;
    seen.add(canon);
    const lines = [`Hi ${a.name || ''},`, ...opts.lines];
    const { text, html } = buildAdminBody(brand, lines, opts.link);
    const res = await enqueueMailRow(env, {
      kind: opts.kind,
      to: email,
      subject: `${brand}: ${opts.subject}`,
      text,
      html,
      priority,
    });
    if (res.status === 'queued' && res.id) queuedIds.push(res.id);
  }
  if (queuedIds.length) await flushOutboxIds(env, queuedIds).catch(() => null);
  return queuedIds.length;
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
  const rows = (await env.DB.prepare('SELECT r.id, r.amount, r.currency, r.failure_reason, r.payment_intent FROM stripe_refunds r WHERE r.failed_at IS NOT NULL AND r.resolved_at IS NULL ORDER BY r.failed_at DESC LIMIT 20').all<{ id: string; amount: number; currency: string | null; failure_reason: string | null; payment_intent: string }>()).results;
  if (!rows.length) return 0;
  const lines = [`${rows.length} Stripe refund${rows.length > 1 ? 's' : ''} failed and need${rows.length > 1 ? '' : 's'} a look. The buyer keeps the game and the sale counts again until the money goes back.`,
    ...rows.map((r) => `${r.id} (${r.payment_intent}): ${money(r.amount, r.currency || 'gbp')}, ${r.failure_reason || 'failed'}`)];
  return alertActiveAdmins(env, {
    category: 'money', kind: 'refund_failed', subject: 'a refund failed', lines,
    link: { href: `${adminOriginOf(env, origin)}/money`, label: 'Open Admin, Money' }, priority: 0,
  });
}

/** Tells each creator who sells, or has earnings, about a scheduled commission change (payments v7.3 §5: at least 30
 *  days' notice, by email and in the console). Orders placed before the date keep their rate. */
export async function commissionChangeMail(env: Env, origin?: string): Promise<number> {
  const s = await getSettings(env, true), on = String(s.commission_change_on || '');
  if (!on) return 0;
  const rows = (await env.DB.prepare(`SELECT DISTINCT u.email, u.name FROM users u WHERE u.status = 'active' AND u.email IS NOT NULL AND u.email NOT LIKE '%.invalid' AND (
      EXISTS (SELECT 1 FROM projects p WHERE p.owner_id = u.id AND (p.price_cents > 0 OR p.skill_price_cents > 0))
      OR EXISTS (SELECT 1 FROM creator_ledger l WHERE l.user_id = u.id))`).all<{ email: string; name: string }>()).results;
  const brand = String(s.brand_name || 'HearthCade');
  const href = `${origin || creatorOriginOf(env)}/console/earnings`;
  let n = 0;
  for (const r of rows) {
    const lines = [
      `From ${on} (UTC), new orders for your games and build skills use a platform commission of ${s.platform_fee_percent_next}% (${s.platform_fee_open_percent_next}% for games that share their build skill for free, ${s.skill_fee_percent_next}% on paid build skill sales). Until then it stays ${s.platform_fee_percent}% (${s.platform_fee_open_percent}%, ${s.skill_fee_percent}% on skills).`,
      'Orders placed before that date, and the earnings you already have, keep their original rate. Payment and payout fees are still included in the commission. If you do not want to sell at the new rate, you can stop selling before it applies.',
    ];
    const subject = `${brand}: the platform commission changes on ${on}`;
    const text = [`Hi ${r.name || ''},`, ...lines, `See your earnings: ${href}`, `— ${brand}`].join('\n\n');
    const html = `<p>Hi ${esc(r.name || '')},</p>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<p><a href="${esc(href)}">See your earnings</a></p><p>— ${esc(brand)}</p>`;
    const res = await enqueueMail(env, {
      kind: 'commission_change',
      to: r.email,
      subject,
      text,
      html,
      priority: 3,
      dedupeKey: `commission:${on}:${canonicalEmailKey(r.email)}`,
      cooldownMs: 7 * 86400_000,
    });
    if (res === 'queued') n++;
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
    [text.replace('{until}', until)], { href: `${origin || creatorOriginOf(env)}/console/earnings`, label: 'Open your earnings' });
}

/** Tells the admins that the oldest eligible withdrawal has waited for cash longer than the alert threshold (v7.5 §7): the
 *  Wise GBP balance needs a top-up. The queue is never reordered. */
export async function payoutWaitMail(env: Env, p: { id: string; amount_pence: number; since: number; days: number }, origin?: string): Promise<number> {
  const lines = [`The oldest withdrawal waiting to be funded (${p.id}, ${gbp(p.amount_pence)}) has waited ${p.days} business days for cash since ${new Date(p.since).toISOString().slice(0, 10)}.`,
    'Top up the Wise GBP balance above the reserve floor. Later withdrawals wait behind it; the queue is not reordered.'];
  return alertActiveAdmins(env, {
    category: 'money', kind: 'payout_wait', subject: 'a withdrawal is waiting for cash', lines,
    link: { href: `${adminOriginOf(env, origin)}/money`, label: 'Open Admin, Money' }, priority: 0,
  });
}

/** Tells the admins about a money event that needs a person (2026-12-12 payments review): a second or partial dispute, a
 *  prevented dispute, a checkout paid at another amount than its order, a returned withdrawal that came back short. The
 *  admin backend may name vendors. Best effort: the event itself is already recorded. */
export async function moneyAlertMail(env: Env, subject: string, lines: string[], origin?: string): Promise<number> {
  console.warn('money alert', subject, lines.join(' | '));
  return alertActiveAdmins(env, {
    category: 'money', kind: 'money_alert', subject, lines,
    link: { href: `${adminOriginOf(env, origin)}/money`, label: 'Open Admin, Money' }, priority: 0,
  }).catch(() => 0);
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
  return simpleMail(env, u.email, u.name || '', subject, lines, { href: `${origin || creatorOriginOf(env)}/console/earnings`, label: 'Open your earnings' }).catch(() => false);
}

/** "Was this you?" (account safety track, risk model §8.4): to the address on file and to any earlier one. */
export async function safetyCheckMail(env: Env, userId: string, earlier: string[] = [], origin?: string, checkId?: string): Promise<number> {
  const u = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(userId).first<{ email: string | null; name: string | null }>();
  const to = [...new Set([u?.email, ...earlier].filter(Boolean) as string[])];
  const trusted = earlier[0] || u?.email;   // the address the account had before the changes: the only one that gets the "yes" link
  const base = origin || creatorOriginOf(env);
  const cid = checkId || (await env.DB.prepare("SELECT id FROM safety_checks WHERE user_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1").bind(userId).first<{ id: string }>().catch(() => null))?.id;
  const link = (kind: 'emergency' | 'yes', sig: string) => `${base}/api/safety/${kind}?id=${encodeURIComponent(cid!)}&sig=${encodeURIComponent(sig)}`;
  const signed = !!cid && !!env.SESSION_SECRET;
  const emergencyUrl = signed ? link('emergency', await safetyEmergencySig(env, cid, userId)) : null;
  const yesUrl = signed ? link('yes', await safetyYesSig(env, cid, userId)) : null;
  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  const lines = [
    "Your account's sign-in details and payout account were changed from a new device. Was this you?",
    'Until you answer, withdrawals not yet sent wait. If it was not you, use the emergency stop: we lock your payout details, undo the recent changes to how your account signs in, disconnect every agent and sign out every device. It works for 7 days, also when you cannot sign in.',
  ];
  const earningsUrl = `${base}/console/earnings`;
  let n = 0;
  for (const a of to) {
    const links: [string, string][] = [
      ...(emergencyUrl ? [["No, it wasn't me: emergency stop", emergencyUrl] as [string, string]] : []),
      ...(yesUrl && a === trusted ? [['Yes, it was me', yesUrl] as [string, string]] : []),
      ['Open your earnings', earningsUrl],
    ];
    const text = [`Hi ${u?.name || ''},`, ...lines, ...links.map(([l, h]) => `${l}: ${h}`), `— ${brand}`].join('\n\n');
    const html = `<p>Hi ${esc(u?.name || '')},</p>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}${links.map(([l, h]) => `<p><a href="${esc(h)}">${esc(l)}</a></p>`).join('')}<p>— ${esc(brand)}</p>`;
    if (await sendMail(env, { to: a, subject: `${brand}: was this you?`, text, html }, { priority: 'security' }).catch(() => false)) n++;
  }
  return n;
}

// ---- requests to move a game to the main store (src/shelf-requests.ts) ---------------------------------------------
/** Tells the admins a creator asked for their game to move from the New shelf to the main store. */
export async function shelfRequestAdminMail(env: Env, r: { title: string; slug: string; author: string; note: string }, origin?: string): Promise<number> {
  const lines = [`${r.author} asks for ${r.title} (/g/${r.slug}) to move from the New shelf to the main store.`, `Their note: ${r.note}`, 'Approve it to move the game now, or decline it with a reason the creator will see.'];
  return alertActiveAdmins(env, {
    category: 'safety', kind: 'shelf_request', subject: `${r.title} asks to join the main store`, lines,
    link: { href: `${adminOriginOf(env, origin)}/games`, label: 'Open Admin, Games' }, priority: 1,
  }).catch(() => 0);
}

/** A player reported a game for phishing or malware (audit R19 re-review): the first such report on a version reaches the
 *  admins at once, for a quick protective review, instead of waiting for enough reports to hide it. */
export async function severeReportAdminMail(env: Env, r: { title: string; slug: string; reason: string; version: number | null }, origin?: string): Promise<number> {
  const what = r.reason === 'phishing' ? 'phishing (asking for passwords or payment details)' : 'malicious code';
  const lines = [`A player reported ${r.title} (/g/${r.slug}${r.version ? `, version ${r.version}` : ''}) for ${what}.`, 'One report is enough to look now: check the game, then hide it, take it offline, or dismiss the report.'];
  return alertActiveAdmins(env, {
    category: 'safety', kind: 'severe_report', subject: `Urgent report: ${r.title}`, lines,
    link: { href: `${adminOriginOf(env, origin)}/games`, label: 'Open Admin, Games' }, priority: 1,
  }).catch(() => 0);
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

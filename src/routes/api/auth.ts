// Layer 3 HTTP Adapter: Authentication, Accounts, Passkeys, Two-Factor & Sessions.
import { AppError, bad, forbidden, notFound, type User } from '../../env';
import {
  activeLoginId,
  clearGuestCookie,
  clientNet,
  ipHash,
  existingGuestId,
  hasMark,
  loginIdOf,
  newUserId,
  rateLimit,
  requireUser,
  sessionCookies,
  setMark,
  underLimit,
  type Ctx,
} from '../../auth';
import {
  CODE_TTL_MS,
  canonicalEmailKey,
  checkCode,
  cleanName,
  confirmWindowFor,
  confirmedUntil,
  markConfirmed,
  newSignupLink,
  normEmail,
  peekSignupLink,
  publicDisplayName,
  safeNext,
  startCode,
  takeSignupLink,
  validEmail,
} from '../../email-auth';
import {
  ALGS,
  PASSKEY_CHALLENGE_TTL_MS,
  passkeyName,
  verifyAssertion,
  verifyRegistration,
  type AssertionJSON,
  type RegistrationJSON,
} from '../../passkey';
import { sendAuthMail } from '../../auth-mail';
import { dropHandoff, handoffSite, issueHandoff, peekHandoff, redeemHandoff } from '../../handoff';
import { mfaRequiredError, requireConfirmed, requireMfa, requireMfaIfStrong, stepUpByFactor } from '../../mfa';
import { authFeature } from '../../auth-feature';
import { pageLang } from '../../consent-text';
import { deleteAccount, deleteBlocker } from '../../account';
import { devMailOn, devOutbox, testMailbox } from '../../mail';
import {
  TWO_FACTOR_CODES_PER_15_MIN,
  TWO_FACTOR_CODES_PER_DAY,
  answerChallenge,
  beginSetup,
  checkFactorCode,
  confirmSetup,
  countCodeTry,
  replaceRecoveryCodes,
  startChallenge,
  twoFactorOn,
  twoFactorState,
} from '../../two-factor';
import { addSeen, clearSeen, seenList, setPrefs } from '../../account-prefs';
import { adForSignup, adsOn, attachAdClick } from '../../ads';
import { grantLicense } from '../../license';
import { getSettings, SETTING_DEFS } from '../../settings';
import { stripeReady } from '../../stripe';
import { DEFAULT_BRAND } from '../../contracts/game';
import { writingProblem } from '../../text-rules.js';
// @ts-ignore plain JS module
import { ensureProfile, renameStmt } from '../../social-rules.js';
// @ts-ignore plain JS module
import { claimGuest, guestProgress } from '../../session-binding.js';
import { recordSecurity } from '../../safety';
import { pageMeta, parsePage } from '../../paging';
import { b64u, now, parseJson, safeEqual, token, unb64 } from '../../util';
import { media } from '../../services/games';
import {
  closeUserSocialSocketsIfPresent,
  disableTwoFactorAndRotateSession,
  endOtherSessionsForUser,
  getUserAccountMembershipFlags,
  logoutSession,
  pubUser,
  signInSession,
} from '../../services/users';
import { createRouter } from './shared';
import { turnstileSiteKey, verifyTurnstile, type TurnstilePayload } from '../../turnstile';
import { isAdminAccessSso } from '../../cf-access';
import type {} from '../../sandbox/stage';

export { TWO_FACTOR_CODES_PER_15_MIN, TWO_FACTOR_CODES_PER_DAY, requireConfirmed, stepUpByFactor };

const api = createRouter();

const emailFailed = () =>
  new AppError(503, 'We could not send the email right now. Try again in a few minutes.', 'email_failed');
const authLinks = (origin: string, email: string, next: string | null) => {
  const q = (p: string) =>
    `${origin}${p}?email=${encodeURIComponent(email)}${next ? `&next=${encodeURIComponent(next)}` : ''}`;
  return { login: q('/login'), signup: q('/signup') };
};

async function adminSiteGate(c: Ctx): Promise<boolean> {
  if (c.get('site') !== 'admin') return false;
  const anyAdmin = await c.env.DB.prepare("SELECT 1 FROM users WHERE role = 'admin' AND status != 'deleted' LIMIT 1").first();
  return !!anyAdmin;
}
const adminOnlyError = () => new AppError(403, 'Only administrator accounts can sign in here.', 'admin_only');

// ----- config + me + prefs -----------------------------------------------------------------------
api.get('/auth-feature', async (c) => {
  const origin = c.get('origin');
  c.header('cache-control', 'no-store');
  return c.json(await authFeature(c.env.DB, (key) => media(origin, key)));
});

api.get('/config', async (c) => {
  const s = await getSettings(c.env);
  const out: Record<string, unknown> = {};
  const sites = c.get('sites');
  const site = c.get('site');
  for (const [k, d] of Object.entries(SETTING_DEFS)) {
    if ((d as { public?: boolean }).public) out[k] = (s as Record<string, unknown>)[k];
  }
  const turnstileKey = turnstileSiteKey(c.env);
  return c.json({
    settings: out,
    payments: stripeReady(c.env),
    ads_choice: adsOn(c.env, s),   // whether a visitor from an ad is asked about ad measurement (web/src/ad-choice.tsx)
    ...(turnstileKey ? { turnstile_site_key: turnstileKey } : {}),
    mcp_url: `${c.get('origin')}/mcp`,
    origin: c.get('origin'),
    site,
    sites: sites
      ? site === 'admin'
        ? { play: sites.play, creator: sites.creator, admin: sites.admin, split: sites.split }
        : { play: sites.play, creator: sites.creator, split: sites.split }
      : undefined,
  });
});

api.get('/me', async (c) => {
  const u = c.get('user');
  if (!u) return c.json({ user: null });
  const flags = await getUserAccountMembershipFlags(c.env, u, normEmail);
  return c.json({ user: { ...pubUser(u), ...flags } });
});

api.put('/me/prefs', async (c) => {
  const u = requireUser(c);
  return c.json({ prefs: await setPrefs(c.env.DB, u.id, await c.req.json().catch(() => ({}))) });
});
api.get('/me/queue-seen', async (c) => c.json({ slugs: await seenList(c.env.DB, requireUser(c).id) }));
api.post('/me/queue-seen', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ slugs?: unknown }>().catch(() => ({} as { slugs?: unknown }));
  return c.json({ slugs: await addSeen(c.env.DB, u.id, b.slugs) });
});
api.delete('/me/queue-seen', async (c) => {
  await clearSeen(c.env.DB, requireUser(c).id);
  return c.json({ slugs: [] });
});

// ----- signup + login ----------------------------------------------------------------------------
api.post('/auth/signup', async (c) => {
  if (c.get('site') === 'admin' || (await adminSiteGate(c))) throw adminOnlyError();
  const b = await c.req.json<{ email?: string; name?: string; next?: string; age_confirmed?: unknown } & TurnstilePayload>().catch(() => ({} as any));
  const s = await getSettings(c.env);
  if (!s.signups_open) throw forbidden('Sign-ups are closed right now.');
  await rateLimit(c.env, 'signup:' + clientNet(c.req.raw), 30, 3600);
  if (b.age_confirmed !== true) {
    throw new AppError(400, 'Confirm you are at least 13 years old and agree to the Terms and Privacy Policy.', 'age_confirmed_required');
  }
  const email = normEmail(b.email);
  const next = safeNext(b.next);
  if (!validEmail(email)) throw bad('Enter a valid email address.');
  const name = publicDisplayName(b.name);
  const canon = canonicalEmailKey(email);
  const ageConfirmedAt = now();
  const lang = pageLang(c.req.raw);
  const reqOrigin = c.get('reqOrigin') || c.get('origin');
  const links = authLinks(reqOrigin, email, next);
  const taken = await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(email).first();
  if (testMailbox(c.env, c.req.raw, email)) {
    return c.json({ ok: true, sent: true, test_token: taken ? null : await newSignupLink(c.env, email, name, next, ageConfirmedAt, ageConfirmedAt) });
  }
  await verifyTurnstile(c.env, c.req.raw, b, { requireSiteKey: true });
  await rateLimit(c.env, 'signupcool:' + canon, 1, 45);
  await rateLimit(c.env, 'signupmail:' + canon, 3, 3600);
  await rateLimit(c.env, 'signupmail24:' + canon, 6, 86400);
  if (taken) {
    if (!(await underLimit(c.env, 'signupexists:' + canon, 1, 86400))) return c.json({ ok: true, sent: true });
    if (!(await sendAuthMail(c.env, email, lang, { kind: 'signup_exists', link: links.login }))) throw emailFailed();
    return c.json({ ok: true, sent: true });
  }
  const sent = await sendAuthMail(c.env, email, lang, {
    kind: 'signup_link',
    name,
    link: `${reqOrigin}/verify?token=${await newSignupLink(c.env, email, name, next, ageConfirmedAt, ageConfirmedAt, await adForSignup(c.env, c.req.raw))}`,
  });
  if (!sent) throw emailFailed();
  return c.json({ ok: true, sent: true });
});

api.get('/auth/signup/link', async (c) => {
  if (c.get('site') === 'admin') throw adminOnlyError();
  await rateLimit(c.env, 'signuppeek:' + clientNet(c.req.raw), 60, 3600);
  const l = await peekSignupLink(c.env, String(c.req.query('token') || ''));
  if (!l) {
    throw new AppError(400, 'This link has expired or was already used. Create your account again to get a new link.', 'bad_token');
  }
  const exists = !!(await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(l.email).first());
  return c.json({ email: l.email, name: l.name, exists });
});

api.post('/auth/signup/confirm', async (c) => {
  if (c.get('site') === 'admin' || (await adminSiteGate(c))) throw adminOnlyError();
  const b = await c.req.json<{ token?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'signupconfirm:' + clientNet(c.req.raw), 30, 3600);
  const peek = await peekSignupLink(c.env, String(b.token || ''));
  if (
    peek &&
    !(await getSettings(c.env)).signups_open &&
    !(await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(peek.email).first())
  ) {
    throw forbidden('Sign-ups are closed right now. Your link keeps working until it expires, so try it again later.');
  }
  const l = await takeSignupLink(c.env, String(b.token || ''));
  if (!l) {
    throw new AppError(400, 'This link has expired or was already used. Create your account again to get a new link.', 'bad_token');
  }
  const t = now();
  const ageConfirmedAt = (l as { age_confirmed_at?: number | null }).age_confirmed_at ?? null;
  let u = await c.env.DB.prepare("SELECT id, status FROM users WHERE email = ? AND status != 'deleted'")
    .bind(l.email)
    .first<{ id: string; status: string }>();
  const created = !u;
  if (!u) {
    if (!(await getSettings(c.env)).signups_open) throw forbidden('Sign-ups are closed right now.');
    const id = newUserId();
    await c.env.DB.prepare(
      "INSERT INTO users (id, email, name, pw_hash, created_at, last_seen_at, email_verified_at, age_confirmed_at) VALUES (?, ?, ?, '', ?, ?, ?, ?)",
    )
      .bind(id, l.email, l.name, t, t, t, ageConfirmedAt)
      .run();
    await ensureProfile(c.env.DB, { id, name: l.name }).catch(() => {});
    u = { id, status: 'active' };
  } else {
    if (u.status !== 'active') throw forbidden('This account is suspended.');
    await c.env.DB.prepare(
      'UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?), age_confirmed_at = COALESCE(age_confirmed_at, ?) WHERE id = ?',
    )
      .bind(t, ageConfirmedAt, u.id)
      .run();
    if (await twoFactorOn(c.env, u.id)) {
      return c.json({ ok: true, two_factor: true, challenge: await startChallenge(c.env, u.id), next: l.next });
    }
  }
  await signIn(c, u.id, 'link', false, l.ad);
  return c.json({ ok: true, created, next: l.next });
});

export const LOGIN_MAIL_PER_H = 6;
const KNOWN_NET_S = 90 * 86400;

api.post('/auth/login', async (c) => {
  const b = await c.req.json<{ email?: string; next?: string } & TurnstilePayload>().catch(() => ({} as any));
  const email = normEmail(b.email);
  const net = clientNet(c.req.raw);
  if (!validEmail(email)) throw bad('Enter a valid email address.');
  const canon = canonicalEmailKey(email);
  if (c.get('site') === 'admin') {
    await rateLimit(c.env, 'adminloginnet:' + net, 15, 900);
    await rateLimit(c.env, 'adminlogincode:' + canon + '|' + net, 3, 900);
  }
  await rateLimit(c.env, 'loginnet:' + net, 60, 900);
  await rateLimit(c.env, 'logincode:' + canon + '|' + net, 5, 900);
  await rateLimit(c.env, 'loginall:' + canon + '|' + net, 20, 86400 / 4);
  const isTest = c.get('site') !== 'admin' && testMailbox(c.env, c.req.raw, email);
  if (!isTest) {
    await verifyTurnstile(c.env, c.req.raw, b, { requireSiteKey: true });
    await rateLimit(c.env, 'logincool:' + canon + '|' + net, 1, 45);
    if (!(await hasMark(c.env, 'loginok:' + email + '|' + net))) {
      await rateLimit(c.env, 'loginmail:' + canon, LOGIN_MAIL_PER_H, 3600);
      await rateLimit(c.env, 'loginmail24:' + canon, 15, 86400);
    }
  }
  const u = await c.env.DB.prepare("SELECT id, name, status, role FROM users WHERE email = ? AND status != 'deleted'")
    .bind(email)
    .first<{ id: string; name: string; status: string; role: string }>();
  if ((await adminSiteGate(c)) && (!u || u.role !== 'admin' || u.status !== 'active')) {
    console.warn(JSON.stringify({ event: 'admin_login_refused', email: email.replace(/^(.)[^@]*/, '$1***'), net }));
    throw adminOnlyError();
  }
  const lang = pageLang(c.req.raw);
  const { handle, code } = await startCode(c.env, 'login', email, u?.id || null);
  if (isTest) {
    return c.json({ ok: true, challenge: handle, expires_in: Math.round(CODE_TTL_MS / 1000), test_code: u ? code : null });
  }
  let sent: boolean;
  if (u && code) {
    sent = await sendAuthMail(c.env, email, lang, { kind: 'login_code', name: u.name, code });
  } else {
    if (!(await underLimit(c.env, 'loginunknown:' + canon, 1, 86400))) {
      return c.json({ ok: true, challenge: handle, expires_in: Math.round(CODE_TTL_MS / 1000) });
    }
    sent = await sendAuthMail(c.env, email, lang, {
      kind: 'login_unknown',
      link: authLinks(c.get('reqOrigin') || c.get('origin'), email, safeNext(b.next)).signup,
    });
  }
  if (!sent) throw emailFailed();
  return c.json({ ok: true, challenge: handle, expires_in: Math.round(CODE_TTL_MS / 1000) });
});

api.post('/auth/login/verify', async (c) => {
  const b = await c.req.json<{ challenge?: string; challenges?: unknown; code?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'loginverify:' + clientNet(c.req.raw), 60, 900);
  const earlier = Array.isArray(b.challenges) ? b.challenges.map((h: unknown) => String(h || '')) : [];
  const r = await checkCode(c.env, 'login', [String(b.challenge || ''), ...earlier], String(b.code || ''));
  if (!r.ok) {
    throw r.reason === 'expired'
      ? new AppError(401, 'This code has expired or had too many wrong tries. Ask for a new code.', 'code_expired')
      : new AppError(401, 'That code is not right. Use the code in the latest email from us.', 'bad_email_code');
  }
  const u = await c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?')
    .bind(r.userId)
    .first<{ status: string; role: string }>();
  if (u?.status !== 'active') throw forbidden('This account is suspended.');
  if ((await adminSiteGate(c)) && u.role !== 'admin') throw adminOnlyError();
  await setMark(c.env, 'loginok:' + r.email + '|' + clientNet(c.req.raw), KNOWN_NET_S);
  await c.env.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?')
    .bind(now(), r.userId)
    .run();
  if (await twoFactorOn(c.env, r.userId)) {
    return c.json({ ok: true, two_factor: true, challenge: await startChallenge(c.env, r.userId) });
  }
  return c.json(await signIn(c, r.userId, 'email', false));
});

async function signIn(c: Ctx, userId: string, method: 'email' | 'link' | 'passkey', mfaUsed: boolean, linkAd: string | null = null) {
  const cookies = await signInSession(c.env, c.req.raw, c.get('site'), userId, method, mfaUsed);
  for (const sc of cookies) c.header('set-cookie', sc, { append: true });
  const ad = c.get('site') === 'admin' ? null : await attachAdClick(c.env, c.req.raw, userId, linkAd);
  if (ad) c.header('set-cookie', ad, { append: true });
  return { ok: true as const };
}

api.post('/auth/login/code', async (c) => {
  const b = await c.req.json<{ challenge?: string; code?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'login2fa:' + clientNet(c.req.raw), 30, 900);
  const r = await answerChallenge(c.env, String(b.challenge || ''), String(b.code || ''), now(), (userId) => countCodeTry(c.env, userId));
  if (!r.ok) {
    throw r.reason === 'expired'
      ? new AppError(401, 'This sign-in timed out or had too many wrong codes. Start again with your email.', 'challenge_expired')
      : new AppError(401, 'That code is not right. Check the time on your phone, or use a recovery code.', 'bad_code');
  }
  const u = await c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?')
    .bind(r.userId)
    .first<{ status: string; role: string }>();
  if (u?.status !== 'active') throw forbidden('This account is suspended.');
  if ((await adminSiteGate(c)) && u.role !== 'admin') throw adminOnlyError();
  await signIn(c, r.userId, 'email', true);
  return c.json({
    ok: true,
    used_recovery: r.kind === 'recovery',
    recovery_left: r.kind === 'recovery' ? (await twoFactorState(c.env, r.userId)).recovery_left : undefined,
  });
});

// ----- passkeys ----------------------------------------------------------------------------------
const rpOf = (c: Ctx) => {
  const sites = c.get('sites');
  const reqOrigin = c.get('reqOrigin') || c.get('origin');
  const rpId = sites?.rootDomain
    ? sites.rootDomain.replace(/^\./, '')
    : new URL(reqOrigin).hostname;
  return { origin: reqOrigin, rpId };
};

async function newPasskeyChallenge(c: Ctx, kind: 'register' | 'login' | 'confirm', userId: string | null) {
  const ch = token(32);
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM passkey_challenges WHERE expires_at < ?').bind(t),
    c.env.DB.prepare('INSERT INTO passkey_challenges (id, kind, user_id, expires_at) VALUES (?, ?, ?, ?)').bind(
      ch,
      kind,
      userId,
      t + PASSKEY_CHALLENGE_TTL_MS,
    ),
  ]);
  return ch;
}

async function takePasskeyChallenge(
  c: Ctx,
  cred: { response?: { clientDataJSON?: string } },
  kind: string,
  userId: string | null,
): Promise<string> {
  let ch = '';
  try {
    ch = String(JSON.parse(new TextDecoder().decode(unb64(String(cred?.response?.clientDataJSON || '')))).challenge || '');
  } catch {
    /* refused below */
  }
  const row =
    ch && ch.length < 100
      ? await c.env.DB.prepare(
          'DELETE FROM passkey_challenges WHERE id = ?1 AND kind = ?2 AND expires_at > ?3 RETURNING user_id',
        )
          .bind(ch, kind, now())
          .first<{ user_id: string | null }>()
      : null;
  if (!row || (userId && row.user_id !== userId)) {
    throw new AppError(400, 'This passkey request expired. Try again.', 'passkey_expired');
  }
  return ch;
}

type PasskeyRow = {
  id: string;
  user_id: string;
  public_key: string;
  alg: number;
  sign_count: number;
  transports: string | null;
  name: string;
  created_at: number;
  last_used_at: number | null;
};

const passkeyFailed = (e: unknown) => {
  console.warn('passkey refused', (e as Error).message);
  return new AppError(400, 'That passkey could not be verified. Try again, or sign in with an email code.', 'passkey_failed');
};

async function checkPasskey(c: Ctx, cred: AssertionJSON, kind: 'login' | 'confirm', userId: string | null): Promise<string> {
  const challenge = await takePasskeyChallenge(c, cred, kind, userId);
  const row =
    typeof cred?.id === 'string' && cred.id.length < 1400
      ? await c.env.DB.prepare('SELECT * FROM passkeys WHERE id = ?').bind(cred.id).first<PasskeyRow>()
      : null;
  if (!row || (userId && row.user_id !== userId)) {
    throw new AppError(
      400,
      'This passkey is not on any account here. Sign in with an email code, then add it on your account page.',
      'passkey_unknown',
    );
  }
  let counter: number;
  try {
    counter = await verifyAssertion(
      cred,
      { jwk: JSON.parse(row.public_key), alg: row.alg, counter: row.sign_count },
      { challenge, ...rpOf(c) },
    );
  } catch (e) {
    throw passkeyFailed(e);
  }
  await c.env.DB.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(counter, now(), row.id).run();
  return row.user_id;
}

api.post('/auth/passkey/options', async (c) => {
  const b = await c.req.json<{ purpose?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'pkopts:' + clientNet(c.req.raw), 120, 900);
  const confirm = b.purpose === 'confirm';
  const u = confirm ? requireUser(c) : null;
  const allow = u
    ? (
        await c.env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?')
          .bind(u.id)
          .all<{ id: string; transports: string | null }>()
      ).results
    : [];
  if (u && !allow.length) throw new AppError(409, 'This account has no passkey yet.', 'no_passkey');
  return c.json({
    challenge: await newPasskeyChallenge(c, confirm ? 'confirm' : 'login', u?.id || null),
    rpId: rpOf(c).rpId,
    timeout: PASSKEY_CHALLENGE_TTL_MS,
    userVerification: 'required',
    allowCredentials: allow.map((p) => ({
      type: 'public-key',
      id: p.id,
      transports: parseJson<string[]>(p.transports, []),
    })),
  });
});

api.post('/auth/passkey/login', async (c) => {
  const b = await c.req.json<{ credential?: AssertionJSON }>().catch(() => ({} as any));
  await rateLimit(c.env, 'pklogin:' + clientNet(c.req.raw), 60, 900);
  const userId = await checkPasskey(c, b.credential as AssertionJSON, 'login', null);
  const u = await c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?')
    .bind(userId)
    .first<{ status: string; role: string }>();
  if (u?.status !== 'active') throw forbidden('This account is suspended.');
  if ((await adminSiteGate(c)) && u.role !== 'admin') throw adminOnlyError();
  return c.json(await signIn(c, userId, 'passkey', true));
});

api.post('/auth/logout', async (c) => {
  const u = c.get('user');
  const site = c.get('site');
  const sbxSso = !!(u && typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox'
    && (await (await import('../../sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, site)));
  const adminSso = !sbxSso && !!(u && (await isAdminAccessSso(c.env, c.req.raw, u, site)));
  const cookies = await logoutSession(c.env, c.req.raw, site, u);
  for (const sc of cookies) c.header('set-cookie', sc, { append: true });
  if (adminSso || sbxSso) {
    return c.json({ ok: true, logout_url: '/cdn-cgi/access/logout' });
  }
  return c.json({ ok: true });
});

api.post('/auth/handoff', async (c) => {
  const u = requireUser(c);
  const site = c.get('site');
  const b = await c.req.json<{ to?: unknown }>().catch(() => ({} as { to?: unknown }));
  const to = handoffSite(b.to);
  const sites = c.get('sites');
  const loginId = await activeLoginId(c.env, c.req.raw, site, sites?.split ? sites.rootDomain : undefined);
  if (!to || site === 'admin' || to === site || !loginId) throw bad('This sign-in cannot be carried there.');
  await rateLimit(c.env, 'handoff:' + u.id, 60, 600);
  return c.json({ code: await issueHandoff(c.env, u.id, loginId, to, await ipHash(c.env, c.req.raw)) });
});

/** True when the browser has an explicit app session on this host (not merely Sandbox CF Access SSO fallback). */
async function hasExplicitUser(c: Ctx): Promise<boolean> {
  const u = c.get('user');
  if (!u) return false;
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    if (await (await import('../../sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, c.get('site'))) return false;
  }
  return true;
}

// Which account a code that arrived with the page is for, so the page can ask before signing in (review 2026-12-20 F10).
// A browser already signed in keeps its sign-in: the code is used up and nothing is shown.
api.post('/auth/handoff/peek', async (c) => {
  const b = await c.req.json<{ code?: unknown }>().catch(() => ({} as { code?: unknown }));
  await rateLimit(c.env, 'handoffredeem:' + clientNet(c.req.raw), 60, 600);
  const code = typeof b.code === 'string' ? b.code : '';
  if (await hasExplicitUser(c)) { if (code) await dropHandoff(c.env, code); return c.json({ ok: true, signed_in: true, account: null }); }
  return c.json({ ok: true, signed_in: false, account: await peekHandoff(c.env, c.req.raw, c.get('site'), code) });
});

api.post('/auth/handoff/redeem', async (c) => {
  const site = c.get('site');
  const b = await c.req.json<{ code?: unknown; decline?: unknown }>().catch(() => ({} as { code?: unknown; decline?: unknown }));
  await rateLimit(c.env, 'handoffredeem:' + clientNet(c.req.raw), 60, 600);
  const code = typeof b.code === 'string' ? b.code : '';
  // "Not me": the person turned the account down, so the code is used up without signing anyone in
  const explicit = await hasExplicitUser(c);
  if (explicit || b.decline === true) { if (code) await dropHandoff(c.env, code); return c.json({ ok: true, signed_in: !!c.get('user'), carried: false }); }
  const r = await redeemHandoff(c.env, c.req.raw, site, code);
  if (!r.ok) return c.json({ ok: true, signed_in: false, carried: false });
  await c.env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(now(), r.userId).run();
  for (const sc of r.cookies) c.header('set-cookie', sc, { append: true });
  return c.json({ ok: true, signed_in: true, carried: true });
});

for (const p of ['/auth/forgot', '/auth/reset', '/auth/password']) {
  api.post(p, () => {
    throw new AppError(410, 'Passwords are gone. Sign in with a code we email you, or with a passkey.', 'no_passwords');
  });
}

api.get('/dev/mail', (c) => {
  if (!devMailOn(c.env)) throw notFound('Not found.');
  const to = normEmail(c.req.query('to'));
  return c.json({ mail: devOutbox.filter((m) => !to || m.to === to).slice(-20) });
});

api.get('/guest-progress', async (c) => {
  const u = requireUser(c);
  const g = await existingGuestId(c.env, c.req.raw);
  return c.json({ games: g ? await guestProgress(c.env.DB, g, u.id) : [] });
});

api.post('/guest-progress', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ move?: boolean }>().catch(() => ({} as { move?: boolean }));
  const g = await existingGuestId(c.env, c.req.raw);
  c.header('set-cookie', clearGuestCookie(c.req.raw), { append: true });
  if (!g) return c.json({ ok: true, moved: 0, kept: 0, games: [] });
  const r = await claimGuest(c.env.DB, g, u.id, u.name, { move: b.move === true, t: now() });
  return c.json({ ok: true, ...(r || { moved: 0, kept: 0, games: [] }) });
});

// ----- account, confirmation, passkeys & two-factor ----------------------------------------------
async function endOtherSessions(c: Ctx, userId: string) {
  return endOtherSessionsForUser(c.env, c.req.raw, c.get('site'), userId);
}

api.get('/account', async (c) => {
  const u = requireUser(c);
  const site = c.get('site');
  const sessionSite = site === 'admin' ? 'admin' : 'app';
  const mine = await loginIdOf(c.req.raw, site);
  const t = now();
  const [rows, sessTot, keys, v] = await Promise.all([
    c.env.DB.prepare(
      'SELECT id, created_at, ua, method FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 50',
    )
      .bind(u.id, sessionSite, t)
      .all<{ id: string; created_at: number; ua: string; method: string | null }>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ?')
      .bind(u.id, sessionSite, t)
      .first<{ n: number }>(),
    c.env.DB.prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at')
      .bind(u.id)
      .all<{ id: string; name: string; created_at: number; last_used_at: number | null }>(),
    c.env.DB.prepare('SELECT email_verified_at FROM users WHERE id = ?').bind(u.id).first<{ email_verified_at: number | null }>(),
  ]);
  const sbxSso = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
    ? await (await import('../../sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, site)
    : false;
  const accessSso = sbxSso || (await isAdminAccessSso(c.env, c.req.raw, u, site));
  return c.json({
    user: pubUser(u),
    created_at: u.created_at,
    email_verified_at: v?.email_verified_at || null,
    sessions: rows.results.map((r) => ({ created_at: r.created_at, ua: r.ua || '', method: r.method || null, current: r.id === mine })),
    sessions_total: sessTot?.n || 0,
    passkeys: keys.results,
    confirmed_until: accessSso ? t + confirmWindowFor(site) : await confirmedUntil(c.env, mine, t, confirmWindowFor(site)),
    delete_blocker: await deleteBlocker(c.env, u),
    two_factor: await twoFactorState(c.env, u.id),
    step_up: u.step_up === 'email' ? 'email' : 'factor',
  });
});

api.put('/account/step-up', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ method?: string }>().catch(() => ({} as { method?: string }));
  const method = b.method === 'email' ? 'email' : b.method === 'factor' ? 'factor' : null;
  if (!method) throw bad('method must be "factor" or "email".');
  if (method === 'email' && u.step_up !== 'email') await requireMfa(c);
  await c.env.DB.prepare('UPDATE users SET step_up = ? WHERE id = ?').bind(method === 'email' ? 'email' : null, u.id).run();
  return c.json({ ok: true, step_up: method });
});

api.get('/account/sessions', async (c) => {
  const u = requireUser(c);
  const site = c.get('site');
  const sessionSite = site === 'admin' ? 'admin' : 'app';
  const mine = await loginIdOf(c.req.raw, site);
  const t = now();
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(
      'SELECT id, created_at, ua, method FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
    )
      .bind(u.id, sessionSite, t, pg.limit, pg.offset)
      .all<{ id: string; created_at: number; ua: string; method: string | null }>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ?')
      .bind(u.id, sessionSite, t)
      .first<{ n: number }>(),
  ]);
  return c.json({
    sessions: rows.results.map((r) => ({ created_at: r.created_at, ua: r.ua || '', method: r.method || null, current: r.id === mine })),
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

api.post('/account/confirm/send', async (c) => {
  const u = requireUser(c);
  if (await stepUpByFactor(c)) throw mfaRequiredError(u);
  await rateLimit(c.env, 'confirmmail:' + u.id, 5, 900);
  const { handle, code } = await startCode(c.env, 'confirm', u.email, u.id);
  if (!(await sendAuthMail(c.env, u.email, pageLang(c.req.raw), { kind: 'confirm_code', name: u.name, code: code! }))) throw emailFailed();
  return c.json({ ok: true, challenge: handle });
});

api.post('/account/confirm', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ challenge?: string; code?: string }>().catch(() => ({} as any));
  if (await stepUpByFactor(c)) throw mfaRequiredError(u);
  await rateLimit(c.env, 'confirmcheck:' + u.id, 20, 900);
  const r = await checkCode(c.env, 'confirm', String(b.challenge || ''), String(b.code || ''));
  if (!r.ok || r.userId !== u.id) {
    throw r.ok || r.reason === 'bad_code'
      ? new AppError(401, 'That code is not right. Use the code in the latest email from us.', 'bad_email_code')
      : new AppError(401, 'This code has expired or had too many wrong tries. Ask for a new code.', 'code_expired');
  }
  const id = await loginIdOf(c.req.raw, c.get('site'));
  if (id) await markConfirmed(c.env, id);
  await c.env.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ? AND email = ?')
    .bind(now(), u.id, r.email)
    .run();
  return c.json({ ok: true, confirmed_until: await confirmedUntil(c.env, id, now(), confirmWindowFor(c.get('site'))) });
});

api.post('/account/confirm/passkey', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ credential?: AssertionJSON }>().catch(() => ({} as any));
  await rateLimit(c.env, 'confirmpk:' + u.id, 20, 900);
  await checkPasskey(c, b.credential as AssertionJSON, 'confirm', u.id);
  const id = await loginIdOf(c.req.raw, c.get('site'));
  if (id) await markConfirmed(c.env, id, now(), true);
  return c.json({ ok: true, confirmed_until: await confirmedUntil(c.env, id, now(), confirmWindowFor(c.get('site'))) });
});

api.post('/account/confirm/two-factor', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ code?: string }>().catch(() => ({} as { code?: string }));
  if (!(await checkFactorCode(c.env, u.id, String(b.code || '')))) {
    throw new AppError(401, 'That code is not right. Use the code your authenticator app shows now.', 'bad_totp');
  }
  const id = await loginIdOf(c.req.raw, c.get('site'));
  if (id) await markConfirmed(c.env, id, now(), true);
  return c.json({ ok: true, confirmed_until: await confirmedUntil(c.env, id, now(), confirmWindowFor(c.get('site'))) });
});

api.post('/account/name', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ name?: string }>().catch(() => ({} as any));
  const name = publicDisplayName(b.name);
  const why = writingProblem(name, { links: false });
  if (why) throw new AppError(400, why, 'name_refused');
  if (name === u.name) return c.json({ ok: true, name });
  await rateLimit(c.env, 'rename:' + u.id, 5, 86400);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, u.id),
    renameStmt(c.env.DB, u.id, name),
  ]);
  return c.json({ ok: true, name });
});

api.post('/account/email/send', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ email?: string }>().catch(() => ({} as any));
  await requireConfirmed(c);
  const email = normEmail(b.email);
  if (!validEmail(email)) throw new AppError(400, 'Enter a valid email address.', 'bad_email');
  if (email === u.email) throw new AppError(409, 'Your account already uses this email.', 'same_email');
  await requireMfa(c);
  await rateLimit(c.env, 'emailchange:' + u.id, 5, 3600);
  if (await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(email).first()) {
    throw new AppError(409, 'Another account uses this email.', 'email_taken');
  }
  const canon = canonicalEmailKey(email);
  await rateLimit(c.env, 'emailchangecool:' + canon, 1, 45);
  await rateLimit(c.env, 'emailchangeto:' + canon, 3, 3600);
  await rateLimit(c.env, 'emailchangeto24:' + canon, 6, 86400);
  const { handle, code } = await startCode(c.env, 'email', email, u.id);
  if (!(await sendAuthMail(c.env, email, pageLang(c.req.raw), { kind: 'email_change_code', name: u.name, code: code! }))) {
    throw emailFailed();
  }
  return c.json({ ok: true, challenge: handle });
});

api.post('/account/email', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ challenge?: string; code?: string }>().catch(() => ({} as any));
  await requireConfirmed(c);
  await requireMfa(c);
  await rateLimit(c.env, 'emailcheck:' + u.id, 20, 900);
  const r = await checkCode(c.env, 'email', String(b.challenge || ''), String(b.code || ''));
  if (!r.ok || r.userId !== u.id) {
    throw r.ok || r.reason === 'bad_code'
      ? new AppError(401, 'That code is not right. Use the code in the latest email from us.', 'bad_email_code')
      : new AppError(401, 'This code has expired or had too many wrong tries. Ask for a new code.', 'code_expired');
  }
  const t = now();
  const upd = await c.env.DB.prepare(
    'UPDATE users SET email = ?, email_verified_at = ?, email_changed_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE email = ? AND id != ?)',
  )
    .bind(r.email, t, t, u.id, r.email, u.id)
    .run()
    .catch(() => null);
  if (!upd?.meta.changes) throw new AppError(409, 'Another account uses this email.', 'email_taken');
  await recordSecurity(c.env, u.id, 'email_changed', u.email).catch(() => 0);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM email_codes WHERE email = ?').bind(u.email),
    c.env.DB.prepare('DELETE FROM signup_links WHERE email = ?').bind(u.email),
  ]);
  await sendAuthMail(c.env, u.email, pageLang(c.req.raw), { kind: 'email_changed', name: u.name, email: r.email }).catch(() => false);
  return c.json({ ok: true, email: r.email });
});

const MAX_PASSKEYS = 20;
api.post('/account/passkeys/options', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  await requireMfaIfStrong(c);
  const have = (
    await c.env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?')
      .bind(u.id)
      .all<{ id: string; transports: string | null }>()
  ).results;
  if (have.length >= MAX_PASSKEYS) {
    throw new AppError(409, `An account can have up to ${MAX_PASSKEYS} passkeys. Remove one first.`, 'too_many');
  }
  const s = await getSettings(c.env);
  return c.json({
    challenge: await newPasskeyChallenge(c, 'register', u.id),
    timeout: PASSKEY_CHALLENGE_TTL_MS,
    attestation: 'none',
    rp: { id: rpOf(c).rpId, name: s.brand_name || DEFAULT_BRAND },
    user: { id: b64u(new TextEncoder().encode(u.id)), name: u.email, displayName: u.name },
    pubKeyCredParams: ALGS.map((alg) => ({ type: 'public-key', alg })),
    excludeCredentials: have.map((p) => ({
      type: 'public-key',
      id: p.id,
      transports: parseJson<string[]>(p.transports, []),
    })),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
  });
});

api.post('/account/passkeys', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ credential?: RegistrationJSON; name?: string }>().catch(() => ({} as any));
  await requireConfirmed(c);
  await requireMfaIfStrong(c);
  const challenge = await takePasskeyChallenge(c, b.credential as RegistrationJSON, 'register', u.id);
  let pk;
  try {
    pk = await verifyRegistration(b.credential as RegistrationJSON, { challenge, ...rpOf(c) });
  } catch (e) {
    throw passkeyFailed(e);
  }
  if (await c.env.DB.prepare('SELECT 1 FROM passkeys WHERE id = ?').bind(pk.id).first()) {
    throw new AppError(409, 'This passkey is already on an account.', 'exists');
  }
  const name = cleanName(b.name) || passkeyName(c.req.header('user-agent') || '');
  await c.env.DB.prepare(
    'INSERT INTO passkeys (id, user_id, public_key, alg, sign_count, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(pk.id, u.id, JSON.stringify(pk.jwk), pk.alg, pk.counter, JSON.stringify(pk.transports), name, now())
    .run();
  await recordSecurity(c.env, u.id, 'passkey_added').catch(() => 0);
  return c.json({ ok: true, id: pk.id, name });
});

api.post('/account/passkeys/:id/rename', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ name?: string }>().catch(() => ({} as any));
  const name = cleanName(b.name);
  if (!name) throw bad('Give the passkey a name.');
  await c.env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').bind(name, c.req.param('id'), u.id).run();
  return c.json({ ok: true });
});

api.post('/account/passkeys/:id/delete', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  await requireMfa(c);
  const del = await c.env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(c.req.param('id'), u.id).run();
  if (del.meta.changes) await recordSecurity(c.env, u.id, 'passkey_removed').catch(() => 0);
  return c.json({ ok: true });
});

// ----- two-factor --------------------------------------------------------------------------------
async function requireCode(c: Ctx, u: User, code: unknown) {
  if (!(await checkFactorCode(c.env, u.id, String(code || '')))) {
    throw new AppError(401, 'That code is not right. Check the time on your phone, or use a recovery code.', 'bad_code');
  }
}

api.post('/account/2fa/setup', async (c) => {
  const u = requireUser(c);
  if (u.totp_enabled_at) throw new AppError(409, 'Two-factor sign-in is already on.', 'already_on');
  await requireConfirmed(c);
  await requireMfaIfStrong(c);
  return c.json(await beginSetup(c.env, u, (await getSettings(c.env)).brand_name || DEFAULT_BRAND));
});

api.post('/account/2fa/enable', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ code?: string }>().catch(() => ({} as any));
  if (u.totp_enabled_at) throw new AppError(409, 'Two-factor sign-in is already on.', 'already_on');
  await requireConfirmed(c);
  await requireMfaIfStrong(c);
  let codes: string[] | null = null;
  await checkFactorCode(c.env, u.id, String(b.code || '').replace(/\s/g, ''), now(), async (env, id, code, at) => (codes = await confirmSetup(env, id, code, at)));
  if (!codes) {
    throw new AppError(400, 'That code is not right, or the setup expired. Check the time on your phone, or start again.', 'bad_code');
  }
  await recordSecurity(c.env, u.id, 'two_factor_on').catch(() => 0);
  return c.json({ ok: true, recovery_codes: codes, ended: await endOtherSessions(c, u.id) });
});

api.post('/account/2fa/disable', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ code?: string }>().catch(() => ({} as any));
  if (!u.totp_enabled_at) return c.json({ ok: true });
  await requireConfirmed(c);
  await requireCode(c, u, b.code);
  const { ended, cookies } = await disableTwoFactorAndRotateSession(c.env, c.req.raw, c.get('site'), u.id);
  for (const sc of cookies) c.header('set-cookie', sc, { append: true });
  return c.json({ ok: true, ended });
});

api.post('/account/2fa/recovery-codes', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ code?: string }>().catch(() => ({} as any));
  if (!u.totp_enabled_at) throw new AppError(409, 'Turn on two-factor sign-in first.', 'not_on');
  await requireConfirmed(c);
  await requireCode(c, u, b.code);
  return c.json({ ok: true, recovery_codes: await replaceRecoveryCodes(c.env, u.id) });
});

api.post('/auth/sessions/end-others', async (c) => {
  const u = requireUser(c);
  return c.json({ ok: true, ended: await endOtherSessions(c, u.id) });
});

api.post('/account/delete', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  const blocker = await deleteBlocker(c.env, u);
  if (blocker) throw new AppError(409, blocker, 'cannot_delete');
  await deleteAccount(c.env, u.id);
  await closeUserSocialSocketsIfPresent(c.env, u.id);
  for (const sc of sessionCookies(c.env, c.req.raw, '', 0, c.get('site'))) c.header('set-cookie', sc, { append: true });
  return c.json({ ok: true });
});

api.post('/claim-admin', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ token?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'claim:' + clientNet(c.req.raw), 10, 3600);
  if (!c.env.ADMIN_CLAIM_TOKEN || !safeEqual(String(b.token || ''), c.env.ADMIN_CLAIM_TOKEN)) {
    throw forbidden('That claim link is not valid.');
  }
  const r = await c.env.DB.prepare(
    "UPDATE users SET role = 'admin', creator = 1, creator_since = COALESCE(creator_since, ?1) WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin') AND NOT EXISTS (SELECT 1 FROM settings WHERE key = '_admin_claimed')",
  )
    .bind(now(), u.id)
    .run();
  if (!r.meta.changes) throw forbidden('This claim link was already used. Ask an admin to promote you.');
  await c.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('_admin_claimed', ?, ?) ON CONFLICT(key) DO NOTHING")
    .bind(JSON.stringify(u.id), now())
    .run();
  await grantLicense(c.env, await getSettings(c.env), u.id, 'lifetime', 'admin', 'claim:' + u.id, 0, true);
  return c.json({ ok: true });
});

export { api as authRoutes };

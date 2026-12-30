// HearthCade 2027 · Key Colour Authentication (Passwordless Email OTP, Passkey, 2FA, Verify, ClaimAdmin)
// Play and Creator share the split auth layout. Admin uses its centered panel.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { announceAuth } from '../account-sync';
import { DisplayNameField } from '../profile-fields';
import { PROFILE_TEXT, validDisplayName } from '../../../src/public-text.js';
import { api, ApiError, shown, Link, navigate, num, previousPage, query, t, useApp, useData, type GameCard } from '../lib';
import { currentSite, siteUrl } from '../site';
import { BrandMark, Button, Eyebrow, Field, Icon, Input, keyStyle, Notice } from '../ui';
import { Skeleton, SkBtn, SkLines, SkT } from '../ui/skeleton';
import { getPasskey, passkeyAutofill, passkeyCancelled, passkeysSupported } from '../passkey';
import { legalTitle } from './Legal';
import { useTallFrame } from '../portrait';
import { TurnstileWidget } from '../turnstile';

const safeNext = (n: string | null | undefined, fallback = '/') => (n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : fallback);
const go = (to: string) => { if (to.startsWith('/authorize') || to.startsWith('/oauth')) location.href = to; else navigate(to, true); };
const RESEND_S = 30;

import { authError } from '../auth-error';
export { authError };

function useCooldown(): [number, () => void] {
  const [until, setUntil] = useState(0), [, tick] = useState(0);
  useEffect(() => { if (!until) return; const i = setInterval(() => { tick((n) => n + 1); if (Date.now() >= until) setUntil(0); }, 1000); return () => clearInterval(i); }, [until]);
  return [until ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0, () => setUntil(Date.now() + RESEND_S * 1000)];
}

type AuthFeature = { game: Pick<GameCard, 'slug' | 'title' | 'cover' | 'portrait' | 'lang' | 'i18n'> | null; games: number };
let lastAuthFeature: AuthFeature | null = null;

function AuthShell({ brand, mode, tools, pending, children }: { brand: string; mode: 'login' | 'signup'; tools?: ReactNode; pending?: boolean; children: ReactNode }) {
  const site = currentSite();
  const creator = site === 'creator';
  const { data } = useData<AuthFeature>(site !== 'play' || pending ? null : '/auth-feature');
  useEffect(() => { if (data) lastAuthFeature = data; }, [data]);
  const feature = data ?? lastAuthFeature;
  const feat = !creator && feature?.game ? shown(feature.game) : null;
  // the tall desktop panel shows the game's portrait cover when it has one (web/src/portrait.ts)
  const art = useRef<HTMLElement>(null), tall = useTallFrame(art, !!feat?.portrait);
  const [artReady, setArtReady] = useState(false);
  // Close returns to the page the visitor came from; with none, to "/" (public on both Play and Creator).
  const close = () => {
    const back = previousPage();
    navigate(back && !/^\/(login|signup)(\?|$)/.test(back) ? back : '/');
  };

  if (site !== 'admin') {
    return (
      <div className="pl-authgrid">
        <aside ref={art} className={`pl-authart${feat?.cover ? ' has-art' : ''}${artReady ? ' art-ready' : ''}`} style={creator ? undefined : keyStyle(feat?.slug || 'hearthcade')}>
          <Link to="/" className="hc-mark"><BrandMark /><span>{brand}</span></Link>
          {feat?.cover && <img src={tall && feat.portrait ? feat.portrait : feat.cover} alt={feat.title} onLoad={() => setArtReady(true)} ref={(el) => { if (el?.complete && el.naturalWidth) setArtReady(true); }} />}
          {creator ? (
            <div className="hc-col" style={{ gap: 14 }}>
              <h2 className="hc-display">{t('Turn ideas into playable web games, fast.', '让想法轻松落地，快速做出可玩游戏。')}</h2>
              <p style={{ maxWidth: '40ch', opacity: 0.9 }}>
                {t('Lightweight web game publishing for individual creators — test ideas effortlessly and iterate fast.', '面向个人创作者的轻量级网页游戏发布平台——轻松验证想法，快速迭代可玩游戏。')}
              </p>
            </div>
          ) : (
            <h2 className="hc-display">
              {mode === 'login' ? t('Welcome back', '欢迎回来') : feature?.games
                ? t('{games} games, one account', '{games} 款游戏，一个账号', { games: num(feature.games) })
                : t('One account for all your games', '一个账号，畅玩所有游戏')}
            </h2>
          )}
        </aside>
        <div className="pl-authform">
          <div className="top">
            <Button type="button" onClick={close} variant="ghost" size="sm" icon={<Icon kind="x" />}>{t('Close', '关闭')}</Button>
            <span className="hc-spacer" />
            {tools}
          </div>
          {children}
        </div>
      </div>
    );
  }

  return (
    <div className="hc-wrap">
      <header className="ap-landtop" style={{ paddingInline: 0 }}>
        <Link to="/" className="hc-mark">
          <BrandMark /><span>{brand}</span>
          <small>{t('Admin', '管理')}</small>
        </Link>
        <div className="r">{tools}</div>
      </header>
      <div className="ap-center">
        <div className="ap-panel" style={{ width: 'min(480px, 100%)', padding: 32 }}>{children}</div>
        <a href={siteUrl('play', '/')} className="hc-link hc-small">← {t('Back to HearthCade', '返回 HearthCade')}</a>
      </div>
    </div>
  );
}

export function AuthSkeleton({ mode, tools, brand }: { mode: 'login' | 'signup'; tools?: ReactNode; brand: string }) {
  const site = currentSite(), admin = site === 'admin', creator = site === 'creator', signup = mode === 'signup';
  const signInTitle = admin ? t('Welcome back', '欢迎回来') : t('Sign in', '登录');
  const next = safeNext(query().get('next'), creator ? '/console' : '/');
  const forAgent = next.startsWith('/authorize') || next.startsWith('/device');
  const nameHint = t('Use a name of {min} to {max} characters.', '名称需为 {min} 到 {max} 个字符。', { min: PROFILE_TEXT.nameMin, max: PROFILE_TEXT.nameMax });
  return (
    <AuthShell brand={brand} mode={mode} tools={tools} pending>
      <Skeleton className="hc-col" style={{ gap: 20 }}>
        <div className="hc-col" style={{ gap: 8 }}>
          <h1 className={admin && !signup ? 'hc-h2' : 'hc-display'}>{signup ? t('Create your account', '创建账户') : signInTitle}</h1>
          <p className="hc-mute">{signup
            ? (forAgent
              ? t('Create an account to connect your agent. You will confirm what it may do after you open the link we email you.', '创建账户以连接你的智能体。打开我们发送的邮件链接后，你将确认它可以执行的操作。')
              : creator
                ? t('Create an individual account to turn ideas into playable web games and iterate fast — one account for playing and creating.', '创建个人账户，把想法快速做成可玩网页游戏并持续迭代——一个账户，既能玩游戏，也能做游戏。')
                : t('One account for playing and for making games.', '一个账户，既能玩游戏，也能做游戏。'))
            : (forAgent
              ? t('Sign in to connect your agent. You will confirm what it may do on the next screen.', '登录以连接你的智能体，下一步你将确认它可以执行的操作。')
              : admin
                ? t('Administrator sign-in only.', '仅限管理员邮箱登录。')
                : creator
                  ? t('Sign in to turn ideas into playable web games and iterate fast — one account for playing and creating.', '登录即可把想法快速做成可玩网页游戏并持续迭代——一个账户，既能玩游戏，也能做游戏。')
                  : t('One account for playing and for making games.', '一个账户，既能玩游戏，也能做游戏。'))}</p>
        </div>
        <div className="hc-col auth-fields">
          {signup && <Field label={t('Display name', '显示名称')} hint={<>{nameHint} 0/{PROFILE_TEXT.nameMax}</>}><Input disabled /></Field>}
          <Field label={t('Email', '邮箱')} hint={signup ? t('We email you a link to confirm it. There are no passwords.', '我们会通过邮件发送确认链接，无需密码。') : t('We email you a code to sign in. There are no passwords.', '我们会通过邮件发送登录验证码，无需密码。')}><Input type="email" disabled /></Field>
          <SkBtn size="lg" w="100%" />
          {!signup && passkeysSupported() && (
            <>
              <div className="or" aria-hidden="true"><span>{t('or', '或')}</span></div>
              <SkBtn size="lg" w="100%" />
            </>
          )}
        </div>
        {signup && <p className="hc-faint fs-xs center"><SkT w="90%" /></p>}
        {!admin && <p className="hc-mute center hc-small"><SkT w="56%" /></p>}
      </Skeleton>
    </AuthShell>
  );
}

export function Auth({ mode, tools }: { mode: 'login' | 'signup'; tools?: ReactNode }) {
  const { user, config } = useApp();
  const next = safeNext(query().get('next'), currentSite() === 'creator' ? '/console' : '/');
  useEffect(() => { if (user) go(next); }, [user]); // eslint-disable-line react-hooks/exhaustive-deps
  const forAgent = next.startsWith('/authorize') || next.startsWith('/device');
  return (
    <AuthShell brand={config.settings.brand_name as string} mode={mode} tools={tools}>
      {mode === 'login' ? <SignIn next={next} forAgent={forAgent} /> : <SignUp next={next} forAgent={forAgent} />}
    </AuthShell>
  );
}

function SignIn({ next, forAgent }: { next: string; forAgent: boolean }) {
  const { refresh, config } = useApp(), site = currentSite();
  const tsSiteKey = config.turnstile_site_key || null;
  const [email, setEmail] = useState(query().get('email') || ''), [code, setCode] = useState(''), [handle, setHandle] = useState(''), [challenge, setChallenge] = useState('');
  const [err, setErr] = useState(''), [busy, setBusy] = useState(''), [wait, startWait] = useCooldown(), [resent, setResent] = useState(false);
  const [tsToken, setTsToken] = useState(''), [tsReset, setTsReset] = useState(0), [tsLoadErr, setTsLoadErr] = useState(false);
  // the handles of codes asked for earlier in this sign-in: an email can arrive late, after a new code was asked for
  const [earlier, setEarlier] = useState<string[]>([]);
  const auto = useRef<AbortController | null>(null);
  const done = async () => { announceAuth(); await refresh(); };
  const primaryVariant = site === 'play' ? 'ink' : 'primary';
  const headingClass = site === 'admin' ? 'hc-h2' : 'hc-display';

  const signInWithPasskey = async (conditional: boolean) => {
    auto.current?.abort();
    const ctl = new AbortController(); auto.current = ctl;
    if (!conditional) { setErr(''); setBusy('passkey'); }
    try {
      const o = await api<Parameters<typeof getPasskey>[0]>('/auth/passkey/options', { body: { purpose: 'login' } });
      const credential = await getPasskey(o, { conditional, signal: ctl.signal });
      setBusy('passkey');
      await api('/auth/passkey/login', { body: { credential } });
      await done();
    } catch (x) {
      if (!conditional && !passkeyCancelled(x) && !ctl.signal.aborted) setErr(authError(x));
      setBusy('');
    }
  };
  useEffect(() => { void passkeyAutofill().then((ok) => { if (ok) void signInWithPasskey(true); }); return () => auto.current?.abort(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const send = async (e?: FormEvent) => {
    e?.preventDefault(); setErr(''); setBusy('send');
    try {
      const r = await api<{ challenge: string }>('/auth/login', {
        body: { email, next, ...(tsToken ? { turnstile_token: tsToken } : {}) },
      });
      auto.current?.abort();
      setResent(!!handle); setEarlier(handle ? [handle, ...earlier].slice(0, 4) : []); setHandle(r.challenge); setCode(''); startWait();
    } catch (x) { setErr(authError(x)); }
    if (tsSiteKey) { setTsToken(''); setTsReset((n) => n + 1); }
    setBusy('');
  };
  const verify = async (e: FormEvent) => {
    e.preventDefault(); setErr(''); setBusy('verify');
    try {
      const r = await api<{ two_factor?: boolean; challenge?: string }>('/auth/login/verify', { body: { challenge: handle, challenges: earlier, code } });
      if (r.two_factor && r.challenge) { setChallenge(r.challenge); setBusy(''); return; }
      await done();
    } catch (x) {
      if (x instanceof ApiError && x.code === 'code_expired') { setHandle(''); setEarlier([]); setCode(''); }
      setErr(authError(x)); setBusy('');
    }
  };

  if (challenge) return <CodeStep challenge={challenge} onRestart={(msg) => { setChallenge(''); setHandle(''); setEarlier([]); setCode(''); setErr(msg); }} />;
  if (handle) return (
    <form onSubmit={verify} className="hc-col auth-fields" style={{ gap: 20 }}>
      <div className="hc-col" style={{ gap: 8 }}>
        <Eyebrow tone="accent">{t('Step 2 of 2', '第 2 步，共 2 步')}</Eyebrow>
        <h1 className={headingClass}>{t('Check your email', '查收邮件')}</h1>
        <p className="hc-mute">{t('If {email} has an account, we sent it a 6-digit code. It works once, for 10 minutes. Some mail providers, such as 163.com and QQ Mail, can take a few minutes to deliver it, so check your spam folder too.', '如果 {email} 有账户，我们已向它发送了 6 位验证码。验证码只能使用一次，10 分钟内有效。部分邮箱（如 163、QQ 邮箱）可能要几分钟才能收到，也请查看垃圾邮件。', { email })}</p>
      </div>
      <Field label={t('6-digit code', '6 位验证码')}>
        <Input value={code} onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} required mono autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" placeholder="123456" className="otp" />
      </Field>
      {resent && !err && <Notice tone="good" role="status">{t('We sent a new code. A code from any of our recent emails works.', '我们已发送新的验证码。最近几封邮件中的验证码都可以使用。')}</Notice>}
      {err && <Notice tone="bad" role="alert">{err}</Notice>}
      <Button type="submit" variant={primaryVariant} size="lg" block loading={busy === 'verify'} disabled={!!busy || code.length !== 6}>
        {t('Sign in', '登录')}
      </Button>
      <TurnstileWidget key="login-resend" siteKey={tsSiteKey} action="login" onToken={setTsToken} onLoadError={() => setTsLoadErr(true)} resetKey={tsReset} />
      <div className="hc-row wrap" style={{ justifyContent: 'center', gap: 18 }}>
        <button type="button" className="hc-link hc-small" disabled={wait > 0 || !!busy || (!!tsSiteKey && !tsToken && !tsLoadErr)} onClick={() => void send()}>{wait > 0 ? t('Send a new code in {n}s', '{n} 秒后可重新发送', { n: wait }) : t('Send a new code', '重新发送验证码')}</button>
        <button type="button" className="hc-link hc-small" onClick={() => { setHandle(''); setEarlier([]); setCode(''); setErr(''); setResent(false); }}>{t('Use a different email', '使用其他邮箱')}</button>
      </div>
    </form>
  );

  return (
    <form onSubmit={send} className="hc-col" style={{ gap: 20 }}>
      <div className="hc-col" style={{ gap: 8 }}>
        <h1 className={headingClass}>{site === 'admin' ? t('Welcome back', '欢迎回来') : t('Sign in', '登录')}</h1>
        <p className="hc-mute">{forAgent
          ? t('Sign in to connect your agent. You will confirm what it may do on the next screen.', '登录以连接你的智能体，下一步你将确认它可以执行的操作。')
          : site === 'admin'
            ? t('Administrator sign-in only.', '仅限管理员邮箱登录。')
            : site === 'creator'
              ? t('Sign in to turn ideas into playable web games and iterate fast — one account for playing and creating.', '登录即可把想法快速做成可玩网页游戏并持续迭代——一个账户，既能玩游戏，也能做游戏。')
              : t('One account for playing and for making games.', '一个账户，既能玩游戏，也能做游戏。')}</p>
      </div>
      <div className="hc-col auth-fields">
        <Field label={t('Email', '邮箱')} hint={t('We email you a code to sign in. There are no passwords.', '我们会通过邮件发送登录验证码，无需密码。')}>
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username webauthn" autoFocus placeholder="you@example.com" />
        </Field>
        <TurnstileWidget key="login-start" siteKey={tsSiteKey} action="login" onToken={setTsToken} onLoadError={() => setTsLoadErr(true)} resetKey={tsReset} />
        {err && <Notice tone="bad" role="alert">{err}</Notice>}
        <Button type="submit" variant={primaryVariant} size="lg" block loading={busy === 'send'} disabled={!!busy || (!!tsSiteKey && !tsToken && !tsLoadErr)}>
          {t('Email me a code', '通过邮件发送验证码')}
        </Button>
        {passkeysSupported() && (
          <>
            <div className="or" aria-hidden="true"><span>{t('or', '或')}</span></div>
            <Button type="button" size="lg" block loading={busy === 'passkey'} disabled={!!busy} onClick={() => void signInWithPasskey(false)} icon={<Icon kind="key" />}>
              {t('Sign in with a passkey', '使用通行密钥登录')}
            </Button>
          </>
        )}
      </div>
      {site !== 'admin' && config.settings.signups_open && (
        <p className="hc-mute center hc-small">
          {t('New here?', '还没有账户？')} <Link to={`/signup?next=${encodeURIComponent(next)}${email ? `&email=${encodeURIComponent(email)}` : ''}`} className="hc-link">{t('Create an account', '立即注册')}</Link>
        </p>
      )}
    </form>
  );
}

function SignUp({ next, forAgent }: { next: string; forAgent: boolean }) {
  const { config } = useApp(), site = currentSite();
  const tsSiteKey = config.turnstile_site_key || null;
  const [email, setEmail] = useState(query().get('email') || ''), [name, setName] = useState(''), [ageOk, setAgeOk] = useState(false), [sent, setSent] = useState(false);
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false), [wait, startWait] = useCooldown(), [again, setAgain] = useState(false);
  const [tsToken, setTsToken] = useState(''), [tsReset, setTsReset] = useState(0), [tsLoadErr, setTsLoadErr] = useState(false);
  const primaryVariant = site === 'play' ? 'ink' : 'primary';

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!validDisplayName(name) || !ageOk) return;
    setErr(''); setBusy(true);
    try {
      await api('/auth/signup', {
        body: { email, name, next, age_confirmed: ageOk, ...(tsToken ? { turnstile_token: tsToken } : {}) },
      });
      setAgain(sent); setSent(true); startWait();
    } catch (x) { setErr(authError(x)); }
    if (tsSiteKey) { setTsToken(''); setTsReset((n) => n + 1); }
    setBusy(false);
  };
  if (sent) return (
    <div className="hc-col auth-fields" style={{ gap: 18 }}>
      <Eyebrow tone="accent">{t('Step 2 of 2', '第 2 步，共 2 步')}</Eyebrow>
      <h1 className="hc-display">{t('Check your email', '查收邮件')}</h1>
      <p className="hc-mute">{t('We sent a link to {email}. Open it to create your account: the account exists only once you do. The link works once, for 24 hours. Check your spam folder if it does not arrive.', '我们已向 {email} 发送了一个链接。打开它即可创建账户：只有打开链接后账户才会创建。链接只能使用一次，24 小时内有效。如果没有收到，请检查垃圾邮件。', { email })}</p>
      {again && !err && <Notice tone="good" role="status">{t('We sent a new link. Use the one in the latest email.', '我们已发送新的链接，请使用最新一封邮件中的链接。')}</Notice>}
      {err && <Notice tone="bad" role="alert">{err}</Notice>}
      <TurnstileWidget key="signup-resend" siteKey={tsSiteKey} action="signup" onToken={setTsToken} onLoadError={() => setTsLoadErr(true)} resetKey={tsReset} />
      <div className="hc-row wrap" style={{ justifyContent: 'center', gap: 18 }}>
        <button type="button" className="hc-link hc-small" disabled={wait > 0 || busy || (!!tsSiteKey && !tsToken && !tsLoadErr)} onClick={() => void submit()}>{wait > 0 ? t('Send a new link in {n}s', '{n} 秒后可重新发送链接', { n: wait }) : t('Send a new link', '重新发送链接')}</button>
        <button type="button" className="hc-link hc-small" onClick={() => { setSent(false); setErr(''); setAgain(false); }}>{t('Use a different email', '使用其他邮箱')}</button>
      </div>
    </div>
  );
  // Sign-ups closed: say so and point to sign-in, with no form to fill in that could only be refused.
  if (!config.settings.signups_open) return (
    <div className="hc-col" style={{ gap: 20 }}>
      <div className="hc-col" style={{ gap: 8 }}>
        <h1 className="hc-display">{t('Sign-ups are closed', '暂未开放注册')}</h1>
        <p className="hc-mute">{t('New accounts cannot be created right now. If you already have an account, sign in with it.', '目前无法创建新账户。如果你已经有账户，请直接登录。')}</p>
      </div>
      <Button to={`/login?next=${encodeURIComponent(next)}`} variant={primaryVariant} size="lg" block>{t('Go to sign in', '去登录')}</Button>
    </div>
  );
  return (
    <form onSubmit={submit} className="hc-col" style={{ gap: 20 }}>
      <div className="hc-col" style={{ gap: 8 }}>
        <h1 className="hc-display">{t('Create your account', '创建账户')}</h1>
        <p className="hc-mute">{forAgent
          ? t('Create an account to connect your agent. You will confirm what it may do after you open the link we email you.', '创建账户以连接你的智能体。打开我们发送的邮件链接后，你将确认它可以执行的操作。')
          : site === 'creator'
            ? t('Create an individual account to turn ideas into playable web games and iterate fast — one account for playing and creating.', '创建个人账户，把想法快速做成可玩网页游戏并持续迭代——一个账户，既能玩游戏，也能做游戏。')
            : t('One account for playing and for making games.', '一个账户，既能玩游戏，也能做游戏。')}</p>
      </div>
      <div className="hc-col auth-fields">
        <DisplayNameField value={name} onChange={setName} autoFocus />
        <Field label={t('Email', '邮箱')} hint={t('We email you a link to confirm it. There are no passwords.', '我们会通过邮件发送确认链接，无需密码。')}><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" /></Field>
        <label className="hc-check-row hc-small">
          <input className="hc-check" type="checkbox" checked={ageOk} onChange={(e) => setAgeOk(e.target.checked)} />
          <span>
            {t('I confirm I am at least 13 years old and agree to the {terms} and the {privacy}.', '我确认我已年满 13 岁，并同意{terms}和{privacy}。').split(/(\{terms\}|\{privacy\})/).map((part, i) => part === '{terms}' ? <a key={i} href="/legal/terms" target="_blank" rel="noopener" className="hc-link">{legalTitle('terms')}</a> : part === '{privacy}' ? <a key={i} href="/legal/privacy" target="_blank" rel="noopener" className="hc-link">{legalTitle('privacy')}</a> : part)}
          </span>
        </label>
        <TurnstileWidget key="signup-start" siteKey={tsSiteKey} action="signup" onToken={setTsToken} onLoadError={() => setTsLoadErr(true)} resetKey={tsReset} />
        {err && <Notice tone="bad" role="alert">{err}</Notice>}
        <Button type="submit" variant={primaryVariant} size="lg" block loading={busy} disabled={busy || !validDisplayName(name) || !ageOk || (!!tsSiteKey && !tsToken && !tsLoadErr)}>{t('Email me a link', '通过邮件发送链接')}</Button>
      </div>
      <p className="hc-mute center hc-small">
        {t('Already have an account?', '已有账户？')} <Link to={`/login?next=${encodeURIComponent(next)}${email ? `&email=${encodeURIComponent(email)}` : ''}`} className="hc-link">{t('Sign in', '登录')}</Link>
      </p>
    </form>
  );
}

function VerifyLoading() {
  return <><h1 className="hc-h2"><SkT w="70%" /></h1><p className="hc-mute"><SkLines lines={2} /></p><SkBtn size="lg" w="100%" /></>;
}

export function VerifySkeleton({ brand }: { brand: string }) {
  return (
    <section className="pl-task" aria-busy="true">
      <div className="panel">
        <Eyebrow tone="accent">{brand}</Eyebrow>
        <VerifyLoading />
      </div>
    </section>
  );
}

export function Verify() {
  const { config, refresh, user } = useApp(), tk = query().get('token') || '';
  const { data, error } = useData<{ email: string; name: string; exists: boolean }>(tk ? `/auth/signup/link?token=${encodeURIComponent(tk)}` : null);
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false), [challenge, setChallenge] = useState(''), [after, setAfter] = useState('/');
  const confirm = async () => {
    setErr(''); setBusy(true);
    try {
      const r = await api<{ two_factor?: boolean; challenge?: string; next?: string | null }>('/auth/signup/confirm', { body: { token: tk } });
      const to = safeNext(r.next);
      if (r.two_factor && r.challenge) { setAfter(to); setChallenge(r.challenge); setBusy(false); return; }
      announceAuth(); await refresh(); go(to);
    } catch (x) { setErr(authError(x)); setBusy(false); }
  };
  if (challenge) return <section className="pl-task"><div className="panel"><CodeStep challenge={challenge} onDone={() => go(after)} onRestart={() => navigate('/login', true)} /></div></section>;
  const broken = !tk || error;
  if (!broken && !data) return <VerifySkeleton brand={config.settings.brand_name} />;
  return (
    <section className="pl-task">
      <div className="panel">
        <Eyebrow tone="accent">{config.settings.brand_name}</Eyebrow>
        {broken ? (
          <>
            <h1 className="hc-h2">{t('This link does not work', '此链接无效')}</h1>
            <p className="hc-mute">{tk ? authError(error) : t('The link is missing its token.', '链接缺少令牌参数。')}</p>
            <Button to="/signup" variant="primary" size="lg" block>{t('Get a new link', '获取新的链接')}</Button>
            <p className="hc-mute center hc-small">{t('Already have an account?', '已有账户？')} <Link to="/login" className="hc-link">{t('Sign in', '登录')}</Link></p>
          </>
        ) : data && (
          <>
            <h1 className="hc-h2">{data.exists ? t('Sign in to your account', '登录你的账户') : t('Create your account', '创建账户')}</h1>
            <p className="hc-mute">{data.exists
              ? t('{email} already has an account. This link signs you in to it.', '{email} 已经有账户了。此链接会让你登录该账户。', { email: data.email })
              : t('Your email {email} is confirmed. Create your account as {name}?', '你的邮箱 {email} 已确认。要以 {name} 的名称创建账户吗？', { email: data.email, name: data.name })}</p>
            {user && <Notice tone="info">{t('You are signed in as {name}. Continuing signs this browser in to the account for {email} instead.', '你当前以 {name} 的身份登录。继续操作会让此浏览器改为登录 {email} 的账户。', { name: user.name, email: data.email })}</Notice>}
            {err && <Notice tone="bad" role="alert">{err}</Notice>}
            <Button variant="primary" size="lg" block loading={busy} disabled={busy} onClick={() => void confirm()}>{data.exists ? t('Sign in', '登录') : t('Create my account', '创建我的账户')}</Button>
          </>
        )}
      </div>
    </section>
  );
}

export function CodeStep({ challenge, onRestart, onDone }: { challenge: string; onRestart: (message: string) => void; onDone?: () => void }) {
  const { refresh } = useApp(), [code, setCode] = useState(''), [recovery, setRecovery] = useState(false), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try { await api('/auth/login/code', { body: { challenge, code } }); announceAuth(); await refresh(); onDone?.(); }
    catch (x) {
      if (x instanceof ApiError && x.code === 'challenge_expired') { onRestart(authError(x)); return; }
      setErr(authError(x)); setCode(''); setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="hc-col" style={{ gap: 18 }}>
      <div className="hc-col" style={{ gap: 8 }}>
        <Eyebrow tone="accent">{t('Two-factor sign-in', '两步验证登录')}</Eyebrow>
        <h1 className="hc-h2">{recovery ? t('Enter a recovery code', '输入恢复码') : t('Enter your code', '输入验证码')}</h1>
        <p className="hc-mute">{recovery
          ? t('Use one of the recovery codes you saved when you turned on two-factor sign-in. Each code works once.', '使用你开启两步验证时保存的恢复码之一。每个恢复码只能使用一次。')
          : t('Open your authenticator app and enter the 6-digit code it shows for this account.', '打开你的身份验证器应用，输入它为此账户显示的 6 位数字验证码。')}</p>
      </div>
      <Field label={recovery ? t('Recovery code', '恢复码') : t('6-digit code', '6 位验证码')}>
        {recovery
          ? <Input key="rc" value={code} onChange={(e) => setCode(e.target.value)} required mono autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="xxxxx-xxxxx" maxLength={20} />
          : <Input key="otp" value={code} onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} required mono autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" placeholder="123456" className="otp" />}
      </Field>
      {err && <Notice tone="bad" role="alert">{err}</Notice>}
      <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={busy || (!recovery && code.length !== 6)}>{t('Verify and sign in', '验证并登录')}</Button>
      <p className="hc-mute center hc-small">
        <button type="button" className="hc-link" onClick={() => { setRecovery(!recovery); setCode(''); setErr(''); }}>{recovery ? t('Use the authenticator app instead', '改用身份验证器应用') : t('Lost your phone? Use a recovery code', '手机丢了？使用恢复码')}</button>
      </p>
      {recovery && <p className="hc-faint fs-sm">{t('No recovery codes either? Contact us from the email on your account and we will help you get back in.', '恢复码也没有了？请用账户邮箱联系我们，我们会帮你恢复访问。')}</p>}
    </form>
  );
}

export function ClaimAdmin() {
  const { refresh, user } = useApp(), [state, setState] = useState<'idle' | 'busy' | 'done' | 'fail'>('idle'), [msg, setMsg] = useState('');
  const token = query().get('token') || '';
  const claim = async () => {
    setState('busy');
    try { await api('/claim-admin', { body: { token } }); await refresh(); setState('done'); }
    catch (e) { setMsg((e as Error).message); setState('fail'); }
  };
  if (!user) return <section className="ap-center"><div className="ap-panel" aria-busy="true"><Eyebrow tone="accent">{t('Platform setup', '平台初始化')}</Eyebrow><h1>{t('Claim the admin console', '认领管理后台')}</h1><SkLines lines={2} /><SkBtn size="lg" w="100%" /></div></section>;
  return (
    <section className="ap-center">
      <div className="ap-panel">
        <Eyebrow tone="accent">{t('Platform setup', '平台初始化')}</Eyebrow>
        <h1>{state === 'done' ? t('You are the administrator', '你已成为管理员') : t('Claim the admin console', '认领管理后台')}</h1>
        {state === 'done' ? (
          <>
            <p className="hc-mute">{t('This link no longer works for anyone else. Open the admin console to set prices, limits and fees.', '该链接已对其他人失效。打开管理后台即可设置价格、限制与费率。')}</p>
            <Button to="/" variant="primary" size="lg" block>{t('Open admin console', '打开管理后台')}</Button>
          </>
        ) : (
          <>
            <p className="hc-mute">{t('This makes the account you are signed in with', '此操作会将当前登录的账户')} <b style={{ color: 'var(--text)' }}>{user.email}</b> {t('the first administrator. It works once.', '设为首位管理员，且只能使用一次。')}</p>
            {state === 'fail' && <Notice tone="bad" role="alert">{msg}</Notice>}
            {!token && <Notice tone="bad">{t('The link is missing its token.', '链接缺少令牌参数。')}</Notice>}
            <Button variant="primary" size="lg" block onClick={claim} loading={state === 'busy'} disabled={!token || state === 'busy'}>{t('Make me the administrator', '设为管理员')}</Button>
          </>
        )}
      </div>
    </section>
  );
}

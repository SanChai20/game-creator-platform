import { useEffect, useState, type FormEvent } from 'react';
import { api, navigate, setConfirmHandler, t, useApp } from './lib';
import { Button, Field, Input, Modal, Notice } from './ui';
import { authError } from './auth-error';
import { getPasskey, passkeyCancelled, passkeysSupported } from './passkey';
import { currentSite } from './site';

// ---- confirming it is you ------------------------------------------------------------------------------------------
/**
 * Sensitive changes (two-factor, passkeys, deleting the account, payout details, approving an agent,
 * changing the email, an admin's money actions) need a fresh proof that the person at this sign-in is its owner: signing
 * in counts for ten minutes (four hours on the admin site), after that a passkey or a code we email; an account with a
 * second factor confirms with it (server answers mfa_required) unless its owner chose the emailed code on the account page.
 * Any page asks for it the same way: when the server
 * answers confirm_required, api() (src/lib.tsx) waits for this dialog and tries the change again once it is given.
 * ConfirmHost is mounted once, at the root of the app.
 */
export function ConfirmHost() {
  const [pending, setPending] = useState<null | ((ok: boolean) => void)>(null);
  const [mode, setMode] = useState<'mfa' | undefined>(undefined);
  const [hasPasskey, setHasPasskey] = useState<boolean | null>(null);
  const [hasTotp, setHasTotp] = useState<boolean | null>(null);
  useEffect(() => setConfirmHandler((m) => new Promise<boolean>((resolve) => {
    setMode(m);
    setHasPasskey(null);
    setHasTotp(null);
    setPending(() => resolve);
  })), []);
  // Refresh passkey and 2FA status every time the dialog opens so newly enabled factors work immediately without reload.
  useEffect(() => {
    if (!pending) return;
    let live = true;
    api<{ passkeys?: unknown[]; two_factor?: { enabled?: boolean } }>('/account').then(
      (a) => {
        if (!live) return;
        setHasPasskey(!!a.passkeys?.length);
        setHasTotp(typeof a.two_factor?.enabled === 'boolean' ? a.two_factor.enabled : null);
      },
      () => {
        if (!live) return;
        setHasPasskey(false);
        setHasTotp(null);
      },
    );
    return () => { live = false; };
  }, [pending]);
  if (!pending) return null;
  const done = (ok: boolean) => { setPending(null); pending(ok); };
  if (mode === 'mfa') return <MfaDialog hasPasskey={!!hasPasskey} hasTotp={hasTotp} checking={hasPasskey === null} onClose={() => done(false)} onConfirmed={async () => done(true)} />;
  return <ConfirmDialog hasPasskey={!!hasPasskey} onClose={() => done(false)} onConfirmed={async () => done(true)} />;
}

/** The older per-page form: confirmation is now asked by api() itself, so `run` only runs the change. */
export function useConfirmGate(_hasPasskey?: boolean, _reload?: () => Promise<void>) {
  return { run: (fn: () => Promise<void>) => fn(), dialog: null };
}

/** Confirming the account's email with a code we send to it: a free trial needs a confirmed email (src/trials.ts). */
export function VerifyEmailDialog({ onClose, onVerified }: { onClose: () => void; onVerified: () => void }) {
  return <ConfirmDialog hasPasskey={false} onClose={onClose} onConfirmed={async () => onVerified()}
    title={t('Confirm your email to try this game', '确认邮箱后即可试玩')}
    text={t('Free trials are for accounts with a confirmed email. We will send a 6-digit code to your email; enter it here and the trial starts.', '免费试玩仅对已确认邮箱的账号开放。我们会向你的邮箱发送 6 位验证码，输入后即可开始试玩。')} />;
}

function ConfirmDialog({ hasPasskey, onClose, onConfirmed, title, text }: { hasPasskey: boolean; onClose: () => void; onConfirmed: () => Promise<void>; title?: string; text?: string }) {
  const { user } = useApp(), [handle, setHandle] = useState(''), [code, setCode] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState('');
  const passkey = async () => {
    setErr(''); setBusy('passkey');
    try { const o = await api<Parameters<typeof getPasskey>[0]>('/auth/passkey/options', { body: { purpose: 'confirm' } }); await api('/account/confirm/passkey', { body: { credential: await getPasskey(o) } }); await onConfirmed(); }
    catch (x) { if (!passkeyCancelled(x)) setErr(authError(x)); setBusy(''); }
  };
  const send = async () => { setErr(''); setBusy('send'); try { setHandle((await api<{ challenge: string }>('/account/confirm/send', { body: {} })).challenge); setCode(''); } catch (x) { setErr(authError(x)); } setBusy(''); };
  const check = async (e: FormEvent) => { e.preventDefault(); setErr(''); setBusy('check'); try { await api('/account/confirm', { body: { challenge: handle, code } }); await onConfirmed(); } catch (x) { setErr(authError(x)); setBusy(''); } };
  return (
    <Modal onClose={onClose}>
      <div className="stack">
        <h2>{title ?? t('Confirm it is you', '确认是你本人')}</h2>
        <p className="mute">{text ?? (currentSite() === 'admin'
          ? t('This change protects your account, so we check it is really you first. After that you can make changes for 4 hours.', '此更改关系到账户安全，所以我们需要先确认是你本人。确认后 4 小时内可以继续更改。')
          : t('This change protects your account, so we check it is really you first. After that you can make changes for 10 minutes.', '此更改关系到账户安全，所以我们需要先确认是你本人。确认后 10 分钟内可以继续更改。'))}</p>
        {handle ? <form onSubmit={check} className="stack">
          <Field label={t('Code we emailed to {email}', '我们发送到 {email} 的验证码', { email: user?.email || '' })}><Input value={code} onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} required mono autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" placeholder="123456" className="otp" /></Field>
          {err && <Notice tone="bad" role="alert">{err}</Notice>}
          <div className="row wrapx"><Button type="submit" variant="primary" disabled={!!busy || code.length !== 6}>{t('Confirm', '确认')}</Button><Button variant="ghost" onClick={() => void send()} disabled={!!busy}>{t('Send a new code', '重新发送验证码')}</Button></div>
        </form> : <>
          {err && <Notice tone="bad" role="alert">{err}</Notice>}
          <div className="stack s">
            {hasPasskey && passkeysSupported() && <Button variant="primary" block onClick={() => void passkey()} disabled={!!busy}>{t('Use a passkey', '使用通行密钥')}</Button>}
            <Button variant={hasPasskey && passkeysSupported() ? undefined : 'primary'} block onClick={() => void send()} disabled={!!busy}>{busy === 'send' ? t('One moment…', '请稍候…') : t('Email me a code', '通过邮件发送验证码')}</Button>
            <Button variant="ghost" block onClick={onClose}>{t('Cancel', '取消')}</Button>
          </div>
        </>}
        {!title && <SetupTip hasPasskey={hasPasskey} onClose={onClose} />}
      </div>
    </Modal>
  );
}

/**
 * Creators without a second factor confirm with an emailed code; the dialog suggests setting one up so important changes
 * can be confirmed with it instead (sanchai, 2026-12-14). Accounts with one confirm with it by default (MfaDialog).
 */
function SetupTip({ hasPasskey, onClose }: { hasPasskey: boolean; onClose: () => void }) {
  const { user } = useApp();
  if (currentSite() !== 'creator' || hasPasskey || (user as { two_factor?: boolean } | null)?.two_factor) return null;
  return (
    <p className="hc-small mute">
      {t('Tip: turn on two-factor sign-in or add a passkey, and you can confirm with it instead of waiting for an email.', '建议：开启两步验证或添加通行密钥，之后即可直接用它确认，无需等待邮件。')}{' '}
      <a className="hc-link" href="/account#acct-security" onClick={(e) => { e.preventDefault(); onClose(); navigate('/account#acct-security'); }}>{t('Set it up', '去设置')}</a>
    </p>
  );
}


/**
 * A second factor for the actions an account takeover aims at (payments v7.5 §3.2: changing the sign-in email or the
 * payout account, authorising a withdrawal): a passkey or the authenticator app. An emailed code is not offered.
 */
function MfaDialog({ hasPasskey, hasTotp, checking, onClose, onConfirmed }: { hasPasskey: boolean; hasTotp: boolean | null; checking: boolean; onClose: () => void; onConfirmed: () => Promise<void> }) {
  const { user } = useApp(), [code, setCode] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState('');
  const totp = hasTotp !== null ? hasTotp : !!(user as { two_factor?: boolean } | null)?.two_factor;
  const passkey = async () => {
    setErr(''); setBusy('passkey');
    try { const o = await api<Parameters<typeof getPasskey>[0]>('/auth/passkey/options', { body: { purpose: 'confirm' } }); await api('/account/confirm/passkey', { body: { credential: await getPasskey(o) } }); await onConfirmed(); }
    catch (x) { if (!passkeyCancelled(x)) setErr(authError(x)); setBusy(''); }
  };
  const check = async (e: FormEvent) => { e.preventDefault(); setErr(''); setBusy('check'); try { await api('/account/confirm/two-factor', { body: { code } }); await onConfirmed(); } catch (x) { setErr(authError(x)); setBusy(''); } };
  return (
    <Modal onClose={onClose}>
      <div className="stack">
        <h2>{t('Confirm with your second factor', '用第二重验证确认')}</h2>
        <p className="mute">{t('Your account has a second factor, so important changes are confirmed with your authenticator app or a passkey.', '你的账户已开启第二重验证，重要操作会使用验证器应用或通行密钥确认。')}</p>
        {totp && <form onSubmit={check} className="stack">
          <Field label={t('Code from your authenticator app', '验证器应用中的验证码')}><Input value={code} onChange={(e) => setCode(e.target.value.slice(0, 20))} required mono autoFocus inputMode="numeric" autoComplete="one-time-code" placeholder="123456" className="otp" /></Field>
          <Button type="submit" variant="primary" disabled={!!busy || code.trim().length < 6}>{t('Confirm', '确认')}</Button>
        </form>}
        {err && <Notice tone="bad" role="alert">{err}</Notice>}
        <div className="stack s">
          {hasPasskey && passkeysSupported() && <Button variant={totp ? undefined : 'primary'} block onClick={() => void passkey()} disabled={!!busy}>{t('Use a passkey', '使用通行密钥')}</Button>}
          {!checking && !totp && !hasPasskey && <Notice tone="warn">{t('Turn on two-factor sign-in or add a passkey on your account page first.', '请先在账户页面开启两步验证或添加通行密钥。')}</Notice>}
          <Button variant="ghost" block onClick={onClose}>{t('Cancel', '取消')}</Button>
        </div>
      </div>
    </Modal>
  );
}

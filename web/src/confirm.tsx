import { useEffect, useState, type FormEvent } from 'react';
import { api, setConfirmHandler, t, useApp } from './lib';
import { Button, Field, Input, Modal, Notice } from './ui';
import { authError } from './pages/Auth';
import { getPasskey, passkeyCancelled, passkeysSupported } from './passkey';

// ---- confirming it is you ------------------------------------------------------------------------------------------
/**
 * Sensitive changes (two-factor, passkeys, deleting the account, the payout account and withdrawals, approving an agent,
 * changing the email, an admin's money actions) need a fresh proof that the person at this sign-in is its owner: signing
 * in counts for ten minutes, after that a passkey or a code we email. Any page asks for it the same way: when the server
 * answers confirm_required, api() (src/lib.tsx) waits for this dialog and tries the change again once it is given.
 * ConfirmHost is mounted once, at the root of the app.
 */
export function ConfirmHost() {
  const [pending, setPending] = useState<null | ((ok: boolean) => void)>(null);
  const [hasPasskey, setHasPasskey] = useState<boolean | null>(null);
  useEffect(() => setConfirmHandler(() => new Promise<boolean>((resolve) => setPending(() => resolve))), []);
  // whether a passkey can be offered: asked when the dialog opens
  useEffect(() => {
    if (!pending || hasPasskey !== null) return;
    api<{ passkeys: unknown[] }>('/account').then((a) => setHasPasskey(!!a.passkeys?.length), () => setHasPasskey(false));
  }, [pending, hasPasskey]);
  if (!pending) return null;
  const done = (ok: boolean) => { setPending(null); pending(ok); };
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
        <p className="mute">{text ?? t('This change protects your account, so we check it is really you first. After that you can make changes for 10 minutes.', '此更改关系到账户安全，所以我们需要先确认是你本人。确认后 10 分钟内可以继续更改。')}</p>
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
      </div>
    </Modal>
  );
}


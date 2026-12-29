import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import qrcode from 'qrcode-generator';
import { announceAuth } from '../account-sync';
import { ago, api, navigate, t, useApp, useData, useLocation } from '../lib';
import { ask } from '../ask';
import { Badge, Button, Field, Icon, Input, ListPager, Notice, Segmented, keyStyle, useClientPage, type IconKind } from '../ui';
import { Sk, Skeleton, SkBtn, SkLines, SkT, SkText } from '../ui/skeleton';
import { FriendsSettings } from '../social';
import { ProfileSettings, ProfileSettingsSkeleton } from '../profile-ui';
import { DisplayNameField } from '../profile-fields';
import { PROFILE_TEXT, validDisplayName } from '../../../src/public-text.js';
import { PushSettings } from '../push-ui';
import { authError } from './Auth';
import { createPasskey, passkeyCancelled, passkeysSupported } from '../passkey';
import { useConfirmGate } from '../confirm';
import { currentSite, siteUrl } from '../site';

interface TwoFactor { enabled: boolean; enabled_at: number | null; recovery_left: number }
interface Passkey { id: string; name: string; created_at: number; last_used_at: number | null }
interface Session { created_at: number; ua: string; method: string | null; current: boolean }
interface AccountData { created_at: number; email_verified_at: number | null; sessions: Session[]; passkeys: Passkey[]; confirmed_until: number; delete_blocker: string | null; two_factor: TwoFactor; step_up?: 'factor' | 'email' }

/** A rough name for the browser a sign-in came from, from its user agent. */
function deviceOf(ua: string) {
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return [b, os].filter(Boolean).join(' · ') || t('Unknown device', '未知设备');
}
const methodOf = (m: string | null) => m === 'passkey' ? t('with a passkey', '使用通行密钥') : m === 'link' ? t('with the sign-up link', '通过注册链接') : m === 'email' ? t('with an email code', '使用邮箱验证码') : '';

// ---- the page ------------------------------------------------------------------------------------------------------
const SECTIONS: readonly (readonly [string, IconKind, () => string])[] = [
  ['security', 'lock', () => t('Sign-in and security', '登录与安全')],
  ['devices', 'desk', () => t('Where you are signed in', '登录设备')],
  ['notifications', 'bell', () => t('Notifications', '通知')],
  ['profile', 'user', () => t('Your profile', '我的资料')],
  ['privacy', 'eye', () => t('Friends and privacy', '好友与隐私')],
  ['delete', 'x', () => t('Delete account', '删除账户')],
];

/** Follows which section is on screen, for the side menu. */
function useSpy(ids: readonly string[]) {
  const [on, setOn0] = useState(ids[0]);
  const lock = useRef(0);
  const setOn = (id: string) => { lock.current = Date.now() + 700; setOn0(id); };
  useEffect(() => {
    const pick = () => {
      if (Date.now() < lock.current) return;
      const line = 120;
      let cur = ids[0];
      for (const id of ids) { const el = document.getElementById('acct-' + id); if (el && el.getBoundingClientRect().top <= line) cur = id; }
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) cur = ids[ids.length - 1];
      setOn0(cur);
    };
    let raf = 0;
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; pick(); }); };
    pick();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => { if (raf) cancelAnimationFrame(raf); window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onScroll); };
  }, [ids]);
  return [on, setOn] as const;
}

function SettingsBlock({ id, title, sub, children }: { id: string; title: ReactNode; sub?: ReactNode; children: ReactNode }) {
  return (
    <section id={'acct-' + id}>
      <h2>{title}</h2>
      {sub && <p>{sub}</p>}
      {children}
    </section>
  );
}

const NO_PASSWORDS = () => t('There are no passwords. You sign in with a code we email you, or with a passkey.', '账户没有密码。你可以使用我们通过邮件发送的验证码登录，或使用通行密钥登录。');
const PASSKEYS_NOTE = () => t('Sign in with your fingerprint, face or device PIN instead of a code. Passkeys are kept by your phone, computer or password manager, and work only on this site, so they cannot be phished.', '使用指纹、面容或设备 PIN 代替验证码登录。通行密钥保存在你的手机、电脑或密码管理器中，只能在本站使用，因此无法被钓鱼窃取。');

export const AccountSkeleton = ({ tfa }: { tfa?: boolean }) => {
  const site = currentSite();
  const nameHint = t('Use a name of {min} to {max} characters.', '名称需为 {min} 到 {max} 个字符。', { min: PROFILE_TEXT.nameMin, max: PROFILE_TEXT.nameMax });
  return (
    <Skeleton className="hc-col" style={{ gap: site === 'play' ? 36 : 24 }}>
      {site === 'play' ? (
        <section className="pl-hero">
          <h1 className="hc-display">{t('Account', '账户')}</h1>
        </section>
      ) : (
        <div className="ap-head">
          <div>
            <h1>{t('Account', '账户')}</h1>
            <p><SkT w={260} /></p>
          </div>
        </div>
      )}
      <div className="pl-settings">
        <nav aria-hidden="true">{SECTIONS.map(([id, icon, label], i) => <a key={id} aria-current={i === 0 ? 'true' : undefined}><Icon kind={icon} />{label()}</a>)}</nav>
        <div>
          <SettingsBlock id="security" title={t('Sign-in and security', '登录与安全')} sub={NO_PASSWORDS()}>
            <div className="hc-row wrap" style={{ gap: 20 }}>
              <Sk kind="dot" className="hc-avatar lg" style={{ background: 'var(--fill-2)' }} />
              <div className="hc-col" style={{ gap: 6, flex: 1, minWidth: 200 }}>
                <b style={{ fontSize: 'var(--fs-xl)' }}><SkT w="min(260px, 70%)" /></b>
                <span className="hc-mute hc-small"><SkT w={220} /></span>
                <div className="hc-row wrap" style={{ gap: 8, marginTop: 4 }}>
                  {[112, 86, 108].map((w) => <Sk key={w} kind="tag" className="sk-badge" w={w} />)}
                </div>
              </div>
            </div>
            <Notice tone="info" title={<SkT w={210} />}><SkLines lines={2} /></Notice>
            <div className="pl-setrow" style={{ borderTop: 0 }}>
              <span><b>{t('Email code', '邮箱验证码')}</b><small><SkT w={240} /></small></span>
              <Badge tone="good">{t('Always on', '始终开启')}</Badge>
            </div>
            <div className="hc-col" style={{ gap: 16, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
              <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Name and email', '名称与邮箱')}</b>
              <div className="pl-2col">
                <div className="hc-col" style={{ gap: 12 }}>
                  <Field label={t('Display name', '显示名称')} hint={<>{nameHint} 0/{PROFILE_TEXT.nameMax}</>}><Input disabled /></Field>
                  <div><SkBtn w={112} /></div>
                </div>
                <div className="hc-col" style={{ gap: 12 }}>
                  <Field label={t('New email', '新邮箱')}><Input type="email" disabled /></Field>
                  <div><SkBtn w={120} /></div>
                </div>
              </div>
              <p className="hc-small">{t('Sign-in codes go to the new address once it is confirmed. We tell the old address about the change.', '新邮箱确认后，登录验证码会发送到新地址。我们会通知旧邮箱此项更改。')}</p>
            </div>
            <div className="hc-col" style={{ gap: 14, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
              <div className="hc-row" style={{ justifyContent: 'space-between' }}>
                <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Passkeys', '通行密钥')}</b>
                <Sk kind="tag" className="sk-badge" w={72} />
              </div>
              <p className="hc-mute">{PASSKEYS_NOTE()}</p>
              <div><SkBtn w={156} /></div>
            </div>
            <div className="hc-col" style={{ gap: 14, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
              <div className="hc-row" style={{ justifyContent: 'space-between' }}>
                <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Two-factor sign-in', '两步验证登录')}</b>
                <Sk kind="tag" className="sk-badge" w={56} />
              </div>
              <p className="hc-mute"><SkLines lines={2} /></p>
              <div className="hc-row wrap"><SkBtn w={172} /></div>
            </div>
            {site !== 'admin' && tfa && (
              <div className="hc-col" style={{ gap: 12, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
                <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Confirming important changes', '重要操作验证方式')}</b>
                <p className="hc-mute"><SkLines lines={2} /></p>
                <div style={{ pointerEvents: 'none' }}>
                  <Segmented<'factor' | 'email'> label={t('Confirm important changes with', '重要操作验证方式')} value="factor" onChange={() => {}}
                    options={[['factor', t('Two-factor (recommended)', '二重验证（推荐）')], ['email', t('Email code', '邮箱验证码')]]} />
                </div>
              </div>
            )}
          </SettingsBlock>
          <SettingsBlock id="devices" title={t('Where you are signed in', '登录设备')}>
            <div className="hc-col" style={{ gap: 14 }}>
              <div>
                {[0, 1].map((i) => (
                  <div key={i} className="pl-setrow" style={i === 0 ? { borderTop: 0 } : undefined}>
                    <span><b><SkT w={132} /></b><small><SkT w={180} /></small></span>
                    {i === 0 && <Sk kind="tag" className="sk-badge" w={92} />}
                  </div>
                ))}
              </div>
              <div><SkBtn w={184} /></div>
            </div>
          </SettingsBlock>
          <SettingsBlock id="notifications" title={t('Notifications', '通知')}>
            {site === 'play' ? <SkText lines={2} /> : (
              <div className="hc-col" style={{ gap: 12 }}>
                <p className="hc-mute">{t('Browser push notifications are managed on HearthCade Play.', '浏览器推送通知请在 HearthCade 游玩站管理。')}</p>
                <div><Button href={siteUrl('play', '/account#acct-notifications')} size="sm">{t('Manage notifications on Play', '前往游玩站管理通知')} →</Button></div>
              </div>
            )}
          </SettingsBlock>
          <SettingsBlock id="profile" title={t('Your profile', '我的资料')}>
            {site === 'admin' ? (
              <div className="hc-col" style={{ gap: 12 }}>
                <p className="hc-mute">{t('Player profile settings are managed on HearthCade Play.', '玩家资料设置请在 HearthCade 游玩站管理。')}</p>
                <div><Button href={siteUrl('play', '/account#acct-profile')} size="sm">{t('Manage profile on Play', '前往游玩站管理资料')} →</Button></div>
              </div>
            ) : <ProfileSettingsSkeleton bare />}
          </SettingsBlock>
          <SettingsBlock id="privacy" title={t('Friends and privacy', '好友与隐私')}>
            {site === 'play' ? <SkText lines={2} /> : (
              <div className="hc-col" style={{ gap: 12 }}>
                <p className="hc-mute">{t('Friends and privacy settings are managed on HearthCade Play.', '好友与隐私设置请在 HearthCade 游玩站管理。')}</p>
                <div><Button href={siteUrl('play', '/account#acct-privacy')} size="sm">{t('Manage privacy on Play', '前往游玩站管理隐私')} →</Button></div>
              </div>
            )}
          </SettingsBlock>
          <SettingsBlock id="delete" title={t('Delete account', '删除账户')}>
            <div className="hc-col" style={{ gap: 16 }}>
              <p className="hc-mute">{t('This removes your email, name, passkeys, saves, stats, scores and reviews, and signs you out everywhere. Your purchase records are kept, because the law requires us to keep them, but no longer show who you are. It cannot be undone.', '这会删除你的邮箱、名称、通行密钥、存档、统计、分数和评价，并在所有设备上退出登录。购买记录依法保留，但不再显示你是谁。此操作无法撤销。')}</p>
              <Notice tone="info"><SkLines lines={2} /></Notice>
            </div>
          </SettingsBlock>
        </div>
      </div>
    </Skeleton>
  );
};

/** The signed-in person's own account: how they sign in, where they are signed in, notifications, privacy, deleting it. */
export function Account() {
  const { user } = useApp(), { data, reload } = useData<AccountData>('/account');
  const loc = useLocation();
  const gate = useConfirmGate(!!data?.passkeys.length, reload);
  const [on, setOn] = useSpy(useMemo(() => SECTIONS.map(([id]) => id), []));
  const ready = !!user && !!data;
  useEffect(() => {
    if (!ready) return;
    const syncHash = (behavior: ScrollBehavior) => {
      const h = typeof location !== 'undefined' ? location.hash : '';
      if (!h.startsWith('#acct-')) return;
      const id = h.slice('#acct-'.length);
      if (!SECTIONS.some(([s]) => s === id)) return;
      setOn(id);
      requestAnimationFrame(() => {
        document.getElementById('acct-' + id)?.scrollIntoView({ behavior, block: 'start' });
      });
    };
    syncHash('auto');
    const onHash = () => syncHash('smooth');
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('popstate', onHash);
    };
  }, [ready, loc]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!user || !data) return <AccountSkeleton tfa={user?.two_factor} />;
  const site = currentSite();
  const tfa = data.two_factor.enabled, keys = data.passkeys.length;
  const level = tfa && keys ? 3 : tfa || keys ? 2 : 1;
  const avatarKs = keyStyle(user.id || user.name);

  return (
    <div className="hc-col" style={{ gap: site === 'play' ? 36 : 24 }}>
      {site === 'play' ? (
        <section className="pl-hero">
          <h1 className="hc-display">{t('Account', '账户')}</h1>
        </section>
      ) : (
        <div className="ap-head">
          <div>
            <h1>{t('Account', '账户')}</h1>
            <p>{user.email} · {t('Joined {when}', '{when}加入', { when: ago(data.created_at) })}</p>
          </div>
        </div>
      )}

      <div className="pl-settings">
        <nav aria-label={t('Account sections', '账户版块')}>
          {SECTIONS.map(([id, icon, label]) => (
            <a
              key={id}
              href={'#acct-' + id}
              aria-current={on === id ? 'true' : undefined}
              onClick={(e) => {
                e.preventDefault();
                setOn(id);
                history.replaceState(null, '', '#acct-' + id);
                document.getElementById('acct-' + id)?.scrollIntoView({ behavior: 'smooth' });
              }}
            >
              <Icon kind={icon} />
              {label()}
            </a>
          ))}
        </nav>

        <div>
          <SettingsBlock id="security" title={t('Sign-in and security', '登录与安全')} sub={NO_PASSWORDS()}>
            <div className="hc-row wrap" style={{ gap: 20 }}>
              <span className="hc-avatar lg" style={avatarKs} aria-hidden="true">{Array.from((user.name || '?').trim())[0]?.toUpperCase()}</span>
              <div className="hc-col" style={{ gap: 6, flex: 1, minWidth: 200 }}>
                <b style={{ fontSize: 'var(--fs-xl)' }}>{user.name}</b>
                <span className="hc-mute hc-small">{user.email} · {t('Joined {when}', '{when}加入', { when: ago(data.created_at) })}</span>
                <div className="hc-row wrap" style={{ gap: 8, marginTop: 4 }}>
                  {data.email_verified_at ? <Badge tone="good">{t('Email confirmed', '邮箱已确认')}</Badge> : <Badge>{t('Email not confirmed yet', '邮箱尚未确认')}</Badge>}
                  <Badge tone={keys ? 'good' : undefined}>{keys === 1 ? t('1 passkey', '1 个通行密钥') : t('{n} passkeys', '{n} 个通行密钥', { n: keys })}</Badge>
                  <Badge tone={tfa ? 'good' : undefined}>{tfa ? t('Two-factor on', '两步验证已开启') : t('Two-factor off', '两步验证未开启')}</Badge>
                  {site === 'admin' && user.role === 'admin' && <Badge tone="accent">{t('Admin', '管理员')}</Badge>}
                </div>
              </div>
            </div>

            <Notice tone={level === 3 ? 'good' : level === 2 ? 'info' : 'warn'} title={level === 3 ? t('Your account is well protected', '你的账户保护得很好') : level === 2 ? t('Your account is protected', '你的账户已受到保护') : t('Add a passkey or two-factor sign-in', '添加通行密钥或两步验证')}>
              {level === 3 ? t('Passkeys and two-factor sign-in are both set up.', '通行密钥和两步验证均已设置。')
                : level === 2 ? (keys ? t('Signing in with a passkey needs your device and its fingerprint, face or PIN. Two-factor sign-in also protects email code sign-ins.', '使用通行密钥登录需要你的设备以及指纹、面容或 PIN。两步验证还能保护邮箱验证码登录。') : t('A passkey makes signing in faster: no code to wait for.', '通行密钥能让登录更快：无需等待验证码。'))
                : t('Right now, anyone who can read your email can sign in. A passkey or two-factor sign-in stops that.', '目前，任何能读取你邮件的人都可以登录。通行密钥或两步验证可以阻止这种情况。')}
            </Notice>

            <div className="pl-setrow" style={{ borderTop: 0 }}>
              <span>
                <b>{t('Email code', '邮箱验证码')}</b>
                <small>{t('A 6-digit code sent to {email} each time you sign in.', '每次登录时发送到 {email} 的 6 位验证码。', { email: user.email })}</small>
              </span>
              <Badge tone="good">{t('Always on', '始终开启')}</Badge>
            </div>

            <NameEmailCard run={gate.run} />
            <PasskeysCard keys={data.passkeys} reload={reload} run={gate.run} />
            <TwoFactorCard state={data.two_factor} creator={user.creator} reload={reload} run={gate.run} />
            {site !== 'admin' && (tfa || keys > 0) && <StepUpCard value={data.step_up === 'email' ? 'email' : 'factor'} reload={reload} />}
          </SettingsBlock>

          <SettingsBlock id="devices" title={t('Where you are signed in', '登录设备')}>
            <Devices sessions={data.sessions} reload={reload} />
          </SettingsBlock>

          <SettingsBlock id="notifications" title={t('Notifications', '通知')}>
            {site === 'play' ? <PushSettings /> : (
              <div className="hc-col" style={{ gap: 12 }}>
                <p className="hc-mute">{t('Browser push notifications are managed on HearthCade Play.', '浏览器推送通知请在 HearthCade 游玩站管理。')}</p>
                <div><Button href={siteUrl('play', '/account#acct-notifications')} size="sm">{t('Manage notifications on Play', '前往游玩站管理通知')} →</Button></div>
              </div>
            )}
          </SettingsBlock>

          <SettingsBlock id="profile" title={t('Your profile', '我的资料')}>
            {site === 'admin' ? (
              <div className="hc-col" style={{ gap: 12 }}>
                <p className="hc-mute">{t('Player profile settings are managed on HearthCade Play.', '玩家资料设置请在 HearthCade 游玩站管理。')}</p>
                <div><Button href={siteUrl('play', '/account#acct-profile')} size="sm">{t('Manage profile on Play', '前往游玩站管理资料')} →</Button></div>
              </div>
            ) : <ProfileSettings />}
          </SettingsBlock>

          <SettingsBlock id="privacy" title={t('Friends and privacy', '好友与隐私')}>
            {site === 'play' ? <FriendsSettings /> : (
              <div className="hc-col" style={{ gap: 12 }}>
                <p className="hc-mute">{t('Friends and privacy settings are managed on HearthCade Play.', '好友与隐私设置请在 HearthCade 游玩站管理。')}</p>
                <div><Button href={siteUrl('play', '/account#acct-privacy')} size="sm">{t('Manage privacy on Play', '前往游玩站管理隐私')} →</Button></div>
              </div>
            )}
          </SettingsBlock>

          <SettingsBlock id="delete" title={t('Delete account', '删除账户')}>
            <DeleteCard blocker={data.delete_blocker} run={gate.run} />
          </SettingsBlock>
        </div>
      </div>
      {gate.dialog}
    </div>
  );
}

type Run = (fn: () => Promise<void>) => Promise<void>;

/** The display name and the sign-in email. A new email gets a code, which moves the account to it. */
function NameEmailCard({ run }: { run: Run }) {
  const { user, refresh } = useApp();
  const [name, setName] = useState(user?.name || ''), [email, setEmail] = useState(''), [code, setCode] = useState(''), [challenge, setChallenge] = useState('');
  const [err, setErr] = useState(''), [msg, setMsg] = useState(''), [busy, setBusy] = useState('');
  const act = async (key: string, fn: () => Promise<void>) => {
    setErr(''); setMsg(''); setBusy(key);
    try { await run(fn); } catch (x) { setErr(authError(x)); }
    setBusy('');
  };
  const saveName = (e: FormEvent) => { e.preventDefault(); if (validDisplayName(name)) void act('name', async () => { await api('/account/name', { body: { name } }); await refresh(); setMsg(t('Name saved.', '名称已保存。')); }); };
  const sendCode = (e: FormEvent) => { e.preventDefault(); void act('send', async () => { const r = await api<{ challenge: string }>('/account/email/send', { body: { email } }); setChallenge(r.challenge); setMsg(t('We sent a code to {email}.', '我们已向 {email} 发送验证码。', { email })); }); };
  const useCode = (e: FormEvent) => { e.preventDefault(); void act('code', async () => { await api('/account/email', { body: { challenge, code } }); setChallenge(''); setCode(''); setEmail(''); await refresh(); setMsg(t('Your account now uses the new email.', '你的账户现在使用新的邮箱。')); }); };

  return (
    <div className="hc-col" style={{ gap: 16, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
      <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Name and email', '名称与邮箱')}</b>
      <div className="pl-2col">
        <form onSubmit={saveName} className="hc-col" style={{ gap: 12 }}>
          <DisplayNameField value={name} onChange={setName} />
          <div><Button type="submit" variant={currentSite() === 'play' ? 'ink' : 'primary'} disabled={busy === 'name' || !validDisplayName(name) || name.trim() === user?.name}>{t('Save name', '保存名称')}</Button></div>
        </form>
        {!challenge ? (
          <form onSubmit={sendCode} className="hc-col" style={{ gap: 12 }}>
            <Field label={t('New email', '新邮箱')}><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={user?.email} autoComplete="email" /></Field>
            <div><Button type="submit" disabled={busy === 'send' || !email.includes('@')}>{t('Send a code', '发送验证码')}</Button></div>
          </form>
        ) : (
          <form onSubmit={useCode} className="hc-col" style={{ gap: 12 }}>
            <Field label={t('Code from the new email', '新邮箱收到的验证码')}><Input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={8} autoFocus /></Field>
            <div className="hc-row">
              <Button type="submit" variant={currentSite() === 'play' ? 'ink' : 'primary'} disabled={busy === 'code' || code.replace(/\D/g, '').length !== 6}>{t('Change email', '更改邮箱')}</Button>
              <Button variant="ghost" onClick={() => { setChallenge(''); setCode(''); }}>{t('Cancel', '取消')}</Button>
            </div>
          </form>
        )}
      </div>
      <p className="hc-small">{t('Sign-in codes go to the new address once it is confirmed. We tell the old address about the change.', '新邮箱确认后，登录验证码会发送到新地址。我们会通知旧邮箱此项更改。')}</p>
      {msg && <Notice tone="good" role="status">{msg}</Notice>}
      {err && <Notice tone="bad" role="alert">{err}</Notice>}
    </div>
  );
}

function PasskeysCard({ keys, reload, run }: { keys: Passkey[]; reload: () => Promise<void>; run: Run }) {
  const { refresh } = useApp();
  const [err, setErr] = useState(''), [msg, setMsg] = useState(''), [busy, setBusy] = useState(''), [edit, setEdit] = useState<{ id: string; name: string } | null>(null);
  const pg = useClientPage(keys, 10);
  const supported = passkeysSupported();
  const act = async (key: string, fn: () => Promise<void>, ok: string) => {
    setErr(''); setMsg(''); setBusy(key);
    try { await run(fn); setMsg(ok); await Promise.all([reload(), refresh()]); } catch (x) { if (!passkeyCancelled(x)) setErr(authError(x)); }
    setBusy('');
  };
  const add = () => act('add', async () => { const o = await api<Parameters<typeof createPasskey>[0]>('/account/passkeys/options', { body: {} }); await api('/account/passkeys', { body: { credential: await createPasskey(o) } }); }, t('Passkey added. Next time, choose Sign in with a passkey.', '通行密钥已添加。下次登录时，选择“使用通行密钥登录”即可。'));
  const remove = async (p: Passkey) => { if (await ask({ title: t('Remove the passkey {name}? You can still sign in with an email code.', '要移除通行密钥 {name} 吗？你仍可使用邮箱验证码登录。', { name: p.name }), confirm: t('Remove', '移除'), danger: true })) void act('del' + p.id, () => api(`/account/passkeys/${encodeURIComponent(p.id)}/delete`, { body: {} }).then(() => {}), t('Passkey removed. Also delete it from your device or password manager.', '通行密钥已移除。也请从你的设备或密码管理器中删除它。')); };
  const rename = (e: FormEvent) => { e.preventDefault(); if (!edit) return; const p = edit; setEdit(null); void act('ren', () => api(`/account/passkeys/${encodeURIComponent(p.id)}/rename`, { body: { name: p.name } }).then(() => {}), t('Passkey renamed.', '通行密钥已重命名。')); };

  return (
    <div className="hc-col" style={{ gap: 14, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
      <div className="hc-row" style={{ justifyContent: 'space-between' }}>
        <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Passkeys', '通行密钥')}</b>
        {keys.length ? <Badge tone="good">{keys.length}</Badge> : <Badge>{t('None yet', '尚未添加')}</Badge>}
      </div>
      <p className="hc-mute">{PASSKEYS_NOTE()}</p>
      {keys.length > 0 && (
        <div>
          {pg.slice.map((p, idx) => (
            <div key={p.id} className="pl-setrow" style={idx === 0 ? { borderTop: 0 } : undefined}>
              {edit?.id === p.id ? (
                <form onSubmit={rename} className="hc-row" style={{ flex: 1 }}>
                  <Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} maxLength={40} autoFocus aria-label={t('Passkey name', '通行密钥名称')} />
                  <Button type="submit" size="sm" variant="primary">{t('Save', '保存')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>{t('Cancel', '取消')}</Button>
                </form>
              ) : (
                <>
                  <span>
                    <b>{p.name}</b>
                    <small>{t('Added {when}', '{when}添加', { when: ago(p.created_at) })}{p.last_used_at ? ' · ' + t('last used {when}', '上次使用于{when}', { when: ago(p.last_used_at) }) : ' · ' + t('not used yet', '尚未使用')}</small>
                  </span>
                  <div className="hc-row">
                    <Button size="sm" variant="ghost" onClick={() => setEdit({ id: p.id, name: p.name })}>{t('Rename', '重命名')}</Button>
                    <Button size="sm" variant="danger" disabled={busy === 'del' + p.id} onClick={() => remove(p)}>{t('Remove', '移除')}</Button>
                  </div>
                </>
              )}
            </div>
          ))}
          <ListPager compact page={pg.page} total={pg.total} perPage={pg.perPage} onPage={pg.setPage} />
        </div>
      )}
      {msg && <Notice tone="good" role="status">{msg}</Notice>}
      {err && <Notice tone="bad" role="alert">{err}</Notice>}
      {supported ? (
        <div>
          <Button variant={keys.length ? 'secondary' : (currentSite() === 'play' ? 'ink' : 'primary')} onClick={() => void add()} disabled={busy === 'add'}>
            <Icon kind="key" />
            {busy === 'add' ? t('One moment…', '请稍候…') : t('Add a passkey', '添加通行密钥')}
          </Button>
        </div>
      ) : (
        <p className="hc-small">{t('This browser cannot make passkeys. Try a recent Chrome, Safari, Edge or Firefox.', '此浏览器无法创建通行密钥。请使用较新版本的 Chrome、Safari、Edge 或 Firefox。')}</p>
      )}
    </div>
  );
}

const SESS_PER = 10;
function Devices({ sessions, reload }: { sessions: Session[]; reload: () => Promise<void> }) {
  const [page, setPage] = useState(1);
  const sess = useData<{ sessions: Session[]; total: number; pages: number }>(`/account/sessions?page=${page}&per_page=${SESS_PER}`);
  useEffect(() => { if (sess.data && page > sess.data.pages) setPage(sess.data.pages); }, [sess.data, page]);
  const [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const shown = sess.data?.sessions ?? sessions.slice(0, SESS_PER);
  const total = sess.data?.total ?? sessions.length;
  const hasOthers = total > 1 || shown.some((s) => !s.current);
  const endOthers = async () => {
    setBusy(true);
    try {
      const r = await api<{ ended: number }>('/auth/sessions/end-others', { body: {} });
      setMsg(r.ended === 1 ? t('1 other sign-in was ended.', '已退出 1 个其他登录。') : t('{n} other sign-ins were ended.', '已退出 {n} 个其他登录。', { n: r.ended }));
      setPage(1);
      await Promise.all([sess.reload(), reload()]);
    } catch (x) { setMsg((x as Error).message); }
    setBusy(false);
  };
  return (
    <div className="hc-col" style={{ gap: 14 }}>
      <div>
        {shown.map((s, i) => (
          <div key={`${page}-${i}`} className="pl-setrow" style={i === 0 ? { borderTop: 0 } : undefined}>
            <span>
              <b>{deviceOf(s.ua)}</b>
              <small>{t('signed in {when}', '{when}登录', { when: ago(s.created_at) })}{s.method ? ' ' + methodOf(s.method) : ''}</small>
            </span>
            {s.current && <Badge tone="good">{t('this browser', '当前浏览器')}</Badge>}
          </div>
        ))}
      </div>
      <ListPager compact page={page} total={total} perPage={SESS_PER} onPage={setPage} />
      {msg && <Notice tone="good" role="status">{msg}</Notice>}
      <div><Button onClick={endOthers} disabled={busy || !hasOthers}>{t('Sign out everywhere else', '退出其他所有设备')}</Button></div>
    </div>
  );
}

// why the account cannot be deleted yet (src/account.ts deleteBlocker), in the reader's language
function blockerText(b: string): string {
  let m: RegExpMatchArray | null;
  if (b.startsWith('An admin account cannot be deleted')) return t('An admin account cannot be deleted. Ask another admin to remove your admin role first.', '管理员账户无法删除。请先让其他管理员移除你的管理员角色。');
  if ((m = b.match(/^You have (a game|(\d+) games) on the platform\./))) return t('You have {n} games on the platform. To delete a creator account, write to us, so the players of your games can be looked after.', '你在平台上有 {n} 款游戏。删除创作者账户需要联系我们，以便妥善安排你游戏的玩家。', { n: m[2] || 1 });
  if (b.startsWith('You have claimed a prize')) return t('You have claimed a prize that has not been sent yet. Wait until it has been sent before deleting your account.', '你领取的奖金尚未汇出。请等奖金汇出后再删除账户。');
  if (b.startsWith('You have an open payment dispute')) return t('You have an open payment dispute. Wait until it is resolved before deleting your account.', '你有一笔未解决的付款争议。请等争议解决后再删除账户。');
  if (b.startsWith('You have an open refund request')) return t('You have an open refund request. Wait until it is resolved before deleting your account.', '你有一笔未处理完的退款申请。请等处理完成后再删除账户。');
  return b;
}

function DeleteCard({ blocker, run }: { blocker: string | null; run: Run }) {
  const { refresh } = useApp(), [sure, setSure] = useState(false), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const deleteIt = async (e: FormEvent) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try { await run(() => api('/account/delete', { body: {} }).then(() => {})); announceAuth(); await refresh(); navigate('/', true); }
    catch (x) { setErr(authError(x)); setBusy(false); }
  };
  return (
    <form onSubmit={deleteIt} className="hc-col" style={{ gap: 16 }}>
      <p className="hc-mute">{t('This removes your email, name, passkeys, saves, stats, scores and reviews, and signs you out everywhere. Your purchase records are kept, because the law requires us to keep them, but no longer show who you are. It cannot be undone.', '这会删除你的邮箱、名称、通行密钥、存档、统计、分数和评价，并在所有设备上退出登录。购买记录依法保留，但不再显示你是谁。此操作无法撤销。')}</p>
      {blocker ? <Notice tone="info">{blockerText(blocker)}</Notice> : (
        <>
          <label className="hc-row hc-small" style={{ cursor: 'pointer' }}>
            <input className="hc-check" type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} />
            <span>{t('I understand that my account and progress are gone for good.', '我了解我的账户和进度将被永久删除。')}</span>
          </label>
          {err && <Notice tone="bad" role="alert">{err}</Notice>}
          <div><Button type="submit" variant="danger-solid" disabled={!sure || busy}>{t('Delete my account', '删除我的账户')}</Button></div>
        </>
      )}
    </form>
  );
}

/** The otpauth link as a QR code, drawn as one SVG path (black on white, as authenticator apps expect, in either theme). */
function Qr({ text }: { text: string }) {
  const { d, n } = useMemo(() => {
    const q = qrcode(0, 'M'); q.addData(text); q.make();
    const n = q.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
    return { d, n };
  }, [text]);
  return <svg className="qr" viewBox={`0 0 ${n + 4} ${n + 4}`} role="img" aria-label={t('QR code for your authenticator app', '用于身份验证器应用的二维码')} shapeRendering="crispEdges"><rect width={n + 4} height={n + 4} fill="#fff" /><path d={d} fill="#000" /></svg>;
}

/** Recovery codes, shown once: copy them or save them as a text file. */
function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const { config } = useApp(), [saved, setSaved] = useState(false), [copied, setCopied] = useState(false);
  const text = `${config.settings.brand_name} ${t('recovery codes', '恢复码')}\n${codes.join('\n')}\n`;
  const copy = async () => { try { await navigator.clipboard.writeText(text); setCopied(true); } catch { /* stay on screen */ } };
  const download = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = 'recovery-codes.txt'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
  return (
    <div className="hc-col" style={{ gap: 14 }}>
      <Notice tone="info" title={t('Save your recovery codes', '保存你的恢复码')}>{t('If you lose your phone, each of these codes signs you in once instead of the authenticator. Keep them somewhere safe, like a password manager. This is the only time they are shown.', '如果手机丢失，每个恢复码都可以代替身份验证器登录一次。请把它们保存在安全的地方，例如密码管理器。恢复码只会显示这一次。')}</Notice>
      <ol className="rc-list surface-sub mono">{codes.map((c) => <li key={c}>{c}</li>)}</ol>
      <div className="hc-row wrap"><Button onClick={copy}>{copied ? t('Copied', '已复制') : t('Copy', '复制')}</Button><Button onClick={download}>{t('Download', '下载')}</Button></div>
      <label className="hc-row hc-small"><input className="hc-check" type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> {t('I saved my recovery codes.', '我已保存恢复码。')}</label>
      <div><Button variant="primary" disabled={!saved} onClick={onDone}>{t('Done', '完成')}</Button></div>
    </div>
  );
}

function TwoFactorCard({ state, creator, reload, run }: { state: TwoFactor; creator: boolean; reload: () => Promise<void>; run: Run }) {
  const { refresh } = useApp();
  type Step = 'idle' | 'scan' | 'codes' | 'disable' | 'regen';
  const [step, setStep] = useState<Step>('idle'), [code, setCode] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null), [codes, setCodes] = useState<string[]>([]), [msg, setMsg] = useState('');
  const reset = (s: Step = 'idle') => { setStep(s); setCode(''); setErr(''); setBusy(false); };
  const go = async (fn: () => Promise<void>) => { setErr(''); setBusy(true); try { await run(fn); } catch (x) { setErr(authError(x)); } setBusy(false); };
  const start = () => { setMsg(''); void go(async () => { setSetup(await api('/account/2fa/setup', { body: {} })); setStep('scan'); }); };
  const enable = (e: FormEvent) => { e.preventDefault(); void go(async () => { const r = await api<{ recovery_codes: string[] }>('/account/2fa/enable', { body: { code } }); setCodes(r.recovery_codes); setSetup(null); setCode(''); setStep('codes'); void refresh(); }); };
  const disable = (e: FormEvent) => { e.preventDefault(); void go(async () => { await api('/account/2fa/disable', { body: { code } }); reset(); setMsg(t('Two-factor sign-in is off.', '两步验证登录已关闭。')); await Promise.all([reload(), refresh()]); }); };
  const regen = (e: FormEvent) => { e.preventDefault(); void go(async () => { const r = await api<{ recovery_codes: string[] }>('/account/2fa/recovery-codes', { body: { code } }); setCodes(r.recovery_codes); setCode(''); setStep('codes'); }); };
  const done = () => { setCodes([]); reset(); setMsg(t('Two-factor sign-in is on. Every other sign-in was ended.', '两步验证登录已开启，其他所有登录已退出。')); void Promise.all([reload(), refresh()]); };
  const errLine = err && <Notice tone="bad" role="alert">{err}</Notice>;

  return (
    <div className="hc-col" style={{ gap: 14, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
      <div className="hc-row" style={{ justifyContent: 'space-between' }}>
        <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Two-factor sign-in', '两步验证登录')}</b>
        {state.enabled ? <Badge tone="good">{t('On', '已开启')}</Badge> : <Badge>{t('Off', '未开启')}</Badge>}
      </div>

      {step === 'codes' ? <RecoveryCodes codes={codes} onDone={done} /> : step === 'scan' && setup ? (
        <form onSubmit={enable} className="hc-col" style={{ gap: 16 }}>
          <div className="tfa-setup">
            <Qr text={setup.uri} />
            <div className="hc-col" style={{ gap: 8 }}>
              <b>{t('1. Scan this QR code with your authenticator app', '1. 用身份验证器应用扫描此二维码')}</b>
              <span className="hc-small">{t('Google Authenticator, Microsoft Authenticator, 1Password, Authy or any app that supports authenticator codes. On this phone? Tap the link instead.', '可使用 Google Authenticator、Microsoft Authenticator、1Password、Authy 或任何支持验证码的应用。在这台手机上？直接点击链接即可。')}</span>
              <a className="hc-link hc-small" href={setup.uri}>{t('Open in authenticator app', '在身份验证器应用中打开')}</a>
              <span className="hc-small">{t('Or enter this key by hand:', '或手动输入此密钥：')}</span>
              <code className="hc-code">{setup.secret.match(/.{1,4}/g)!.join(' ')}</code>
            </div>
          </div>
          <Field label={t('2. Enter the 6-digit code the app shows', '2. 输入应用显示的 6 位验证码')}><Input value={code} onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))} required mono autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" placeholder="123456" className="otp" /></Field>
          {errLine}
          <div className="hc-row wrap"><Button type="submit" variant="primary" disabled={busy || code.length !== 6}>{t('Turn on', '开启')}</Button><Button variant="ghost" onClick={() => { setSetup(null); reset(); }}>{t('Cancel', '取消')}</Button></div>
        </form>
      ) : step === 'disable' || step === 'regen' ? (
        <form onSubmit={step === 'disable' ? disable : regen} className="hc-col" style={{ gap: 14 }}>
          <p className="hc-mute">{step === 'disable'
            ? t('Signing in will need only the code we email you (or a passkey). Your recovery codes stop working.', '登录将只需要我们通过邮件发送的验证码（或通行密钥），你的恢复码也将失效。')
            : t('You get ten new recovery codes. The ones you have now stop working.', '你将获得十个新的恢复码，现有的恢复码将失效。')}</p>
          <Field label={t('Code from your authenticator app, or a recovery code', '身份验证器应用中的验证码，或一个恢复码')}><Input value={code} onChange={(e) => setCode(e.target.value)} required mono autoFocus autoComplete="one-time-code" maxLength={20} /></Field>
          {errLine}
          <div className="hc-row wrap"><Button type="submit" variant={step === 'disable' ? 'danger-solid' : 'primary'} disabled={busy}>{step === 'disable' ? t('Turn off two-factor sign-in', '关闭两步验证登录') : t('Get new recovery codes', '获取新的恢复码')}</Button><Button variant="ghost" onClick={() => reset()}>{t('Cancel', '取消')}</Button></div>
        </form>
      ) : state.enabled ? (
        <>
          <p className="hc-mute">{t('After the code we email you, signing in also asks for a code from your authenticator app. On since {when}.', '登录时，在输入我们通过邮件发送的验证码之后，还需要输入身份验证器应用中的验证码。开启于{when}。', { when: ago(state.enabled_at!) })}</p>
          {state.recovery_left <= 3
            ? <Notice tone="bad">{state.recovery_left === 0 ? t('You have no recovery codes left. Get new ones so you can still sign in if you lose your phone.', '你已没有可用的恢复码。请获取新的恢复码，以免手机丢失后无法登录。') : t('Only {n} recovery codes left. Get new ones so you can still sign in if you lose your phone.', '仅剩 {n} 个恢复码。请获取新的恢复码，以免手机丢失后无法登录。', { n: state.recovery_left })}</Notice>
            : <p className="hc-small">{t('{n} recovery codes left.', '剩余 {n} 个恢复码。', { n: state.recovery_left })}</p>}
          {msg && <Notice tone="good" role="status">{msg}</Notice>}
          <div className="hc-row wrap"><Button onClick={() => { setMsg(''); reset('regen'); }}>{t('New recovery codes', '新的恢复码')}</Button><Button variant="danger" onClick={() => { setMsg(''); reset('disable'); }}>{t('Turn off', '关闭')}</Button></div>
        </>
      ) : (
        <>
          <p className="hc-mute">{t('Add a second step to signing in: after the code we email you, a 6-digit code from an authenticator app on your phone. Someone who gets into your email still cannot get in.', '为登录增加第二步：在输入我们通过邮件发送的验证码之后，还需输入手机上身份验证器应用生成的 6 位验证码。即使有人进入了你的邮箱，也无法登录。')}</p>
          {creator && <p className="hc-small">{t('Recommended for creators: it also protects your games, your earnings and the agents you connected.', '推荐创作者开启：它还能保护你的游戏、收益和已连接的智能体。')}</p>}
          {msg && <Notice tone="good" role="status">{msg}</Notice>}
          {errLine}
          <div><Button variant={currentSite() === 'play' ? 'ink' : 'primary'} onClick={start} disabled={busy}>{t('Turn on two-factor sign-in', '开启两步验证登录')}</Button></div>
        </>
      )}
    </div>
  );
}

/**
 * How important actions are confirmed once the account has a second factor (sanchai, 2026-12-14): with it by default, or
 * with an emailed code for someone who prefers that. Moving to the emailed code asks for the second factor once. The
 * selling account, email and factor changes always need the second factor (src/mfa.ts).
 */
function StepUpCard({ value, reload }: { value: 'factor' | 'email'; reload: () => Promise<void> }) {
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const change = async (method: 'factor' | 'email') => {
    if (method === value || busy) return;
    setErr(''); setBusy(true);
    try { await api('/account/step-up', { method: 'PUT', body: { method } }); await reload(); } catch (x) { setErr(authError(x)); }
    setBusy(false);
  };
  return (
    <div className="hc-col" style={{ gap: 12, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
      <b style={{ fontSize: 'var(--fs-lg)' }}>{t('Confirming important changes', '重要操作验证方式')}</b>
      <p className="hc-mute">{value === 'factor'
        ? t('Important actions (refunds, connecting agents, deleting your account) are confirmed with your authenticator app or a passkey instead of an emailed code. Recommended.', '重要操作（退款、连接智能体、删除账户）使用验证器应用或通行密钥确认，不再发送邮箱验证码。推荐使用。')
        : t('Important actions are confirmed with a code we email you. Opening your selling account and changing your email or how you sign in still need your authenticator app or a passkey.', '重要操作使用我们通过邮件发送的验证码确认。打开收款商户账户、更改邮箱或登录方式，仍需验证器应用或通行密钥。')}</p>
      <div>
        <Segmented<'factor' | 'email'> label={t('Confirm important changes with', '重要操作验证方式')} value={value} onChange={(v) => void change(v)}
          options={[['factor', t('Two-factor (recommended)', '二重验证（推荐）')], ['email', t('Email code', '邮箱验证码')]]} />
      </div>
      {err && <Notice tone="bad" role="alert">{err}</Notice>}
    </div>
  );
}

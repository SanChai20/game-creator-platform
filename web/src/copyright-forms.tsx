// The forms on /legal/copyright: a notice of claimed infringement (anyone) and a counter-notice (the signed-in creator of
// the game a notice disabled, opened from the link in our email: ?counter=<reference>). Every element 17 U.S.C. §512
// requires is a required field; the server checks them again (src/copyright-core.ts). The sworn statements stay in
// English, the language of the policy.
import { useState, type ReactNode } from 'react';
import { api, Fail, loginUrl, query, t, useApp, useData, date } from './lib';
import { Button, Field, Input, Notice, Segmented, Textarea } from './ui';
import { TurnstileWidget } from './turnstile';
import type { ApiError } from './lib';

type Kind = 'notice' | 'counter';
const NOTICE_STATEMENTS: [string, string][] = [
  ['good_faith', 'I have a good faith belief that use of the material in the manner complained of is not authorized by the copyright owner, its agent, or the law.'],
  ['accurate', 'The information in this notice is accurate.'],
  ['authorized', 'Under penalty of perjury, I am the owner, or authorized to act on behalf of the owner, of an exclusive right that is allegedly infringed.'],
];
const COUNTER_STATEMENTS: [string, string][] = [
  ['mistake', 'Under penalty of perjury, I have a good faith belief that the material was removed or disabled as a result of mistake or misidentification of the material to be removed or disabled.'],
  ['consent', 'I consent to the jurisdiction of the US federal district court for the judicial district in which my address is located (or, if my address is outside the United States, any judicial district in which the service provider may be found), and I will accept service of process from the person who provided the original notice or an agent of such person.'],
];

export function CopyrightForms() {
  const counterRef = query().get('counter') || '';
  const [kind, setKind] = useState<Kind>(counterRef ? 'counter' : 'notice');
  return (
    <section className="hc-col surface" style={{ gap: 16, padding: 24 }} id="send">
      <h2 className="hc-display">{t('Send a notice or counter-notice', '提交版权通知或反通知')}</h2>
      <Segmented label={t('Form', '表单')} value={kind} onChange={setKind} options={[['notice', t('Copyright notice', '版权侵权通知')], ['counter', t('Counter-notice', '反通知')]]} />
      {kind === 'notice' ? <NoticeForm /> : <CounterForm reference={counterRef} />}
    </section>
  );
}

function useForm(initial: Record<string, string>) {
  const [v, setV] = useState<Record<string, string>>(initial), [ticks, setTicks] = useState<Record<string, boolean>>({});
  const field = (k: string) => ({ value: v[k] || '', onChange: (e: { target: { value: string } }) => setV((o) => ({ ...o, [k]: e.target.value })) });
  const tick = (k: string, text: string) => (
    <label key={k} className="hc-row fs-sm" style={{ alignItems: 'flex-start', gap: 10 }} lang="en">
      <input type="checkbox" className="hc-check" style={{ flexShrink: 0, marginTop: 2 }} checked={!!ticks[k]} onChange={(e) => setTicks((o) => ({ ...o, [k]: e.target.checked }))} required /> <span>{text}</span>
    </label>
  );
  return { v, ticks, field, tick };
}

function Sent({ id, children }: { id: string; children: ReactNode }) {
  return <Notice tone="good" role="status" title={t('Received: {id}', '已收到：{id}', { id })}>{children}</Notice>;
}

function NoticeForm() {
  const { user, config } = useApp(), f = useForm({ email: user?.email || '' });
  const tsSiteKey = config.turnstile_site_key || null;
  const [busy, setBusy] = useState(false), [err, setErr] = useState<ApiError | null>(null), [done, setDone] = useState<string | null>(null);
  const [tsToken, setTsToken] = useState(''), [tsReset, setTsReset] = useState(0), [tsLoadErr, setTsLoadErr] = useState(false);
  if (done) return <Sent id={done}>{t('We emailed you a copy. Our copyright agent reviews it and writes to you when it is decided.', '我们已把副本发到你的邮箱。版权代理人审核后会写信告知结果。')}</Sent>;
  const submit = async (e: { preventDefault: () => void }) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<{ id: string; ids?: string[] }>('/copyright/notices', {
        body: { ...f.v, ...f.ticks, ...(tsToken ? { turnstile_token: tsToken } : {}) },
      });
      setDone((r.ids || [r.id]).join(', '));
    } catch (x) {
      setErr(x as ApiError);
      if (tsSiteKey) { setTsToken(''); setTsReset((n) => n + 1); }
    } finally { setBusy(false); }
  };
  return (
    <form className="hc-col" style={{ gap: 14 }} onSubmit={submit}>
      <p className="hc-small">{t('For the copyright owner or someone authorised to act for them. Every field is required by law unless marked optional.', '供版权所有人或其授权代表使用。除标注“可选”的项目外，所有项目均为法律要求。')}</p>
      <Field label={t('Copyrighted work', '被侵权的作品')} hint={t('What it is and where the original can be seen. For several works, a representative list.', '作品是什么，原作在哪里可以看到。多个作品可列出代表性清单。')}><Textarea rows={3} required {...f.field('work')} /></Field>
      <Field label={t('Infringing material', '涉嫌侵权的内容')} hint={t('The address of each game page, one per line, and what in it infringes.', '每个游戏页面的地址（每行一个），以及其中侵权的部分。')}><Textarea rows={3} required placeholder="https://hearthcade.com/g/…" {...f.field('material')} /></Field>
      <Contact f={f} />
      <Field label={t('Anything else (optional)', '其他说明（可选）')}><Textarea rows={2} {...f.field('explanation')} /></Field>
      <div className="hc-col" style={{ gap: 10 }}>{NOTICE_STATEMENTS.map(([k, s]) => f.tick(k, s))}</div>
      <Field label={t('Signature: type your full name', '签名：输入你的全名')}><Input required {...f.field('signature')} autoComplete="off" /></Field>
      <p className="hc-small">{t('Knowingly misrepresenting that material infringes can make you liable for damages.', '故意虚假陈述内容侵权，可能需承担损害赔偿责任。')}</p>
      <TurnstileWidget siteKey={tsSiteKey} action="copyright_notice" onToken={setTsToken} onLoadError={() => setTsLoadErr(true)} resetKey={tsReset} />
      {err && <Fail error={err} />}
      <div><Button type="submit" variant="primary" loading={busy} disabled={busy || (!!tsSiteKey && !tsToken && !tsLoadErr)}>{t('Send notice', '提交通知')}</Button></div>
    </form>
  );
}

function Contact({ f }: { f: ReturnType<typeof useForm> }) {
  return (
    <>
      <Field label={t('Full name', '全名')}><Input required autoComplete="name" {...f.field('name')} /></Field>
      <Field label={t('Organisation (optional)', '组织（可选）')}><Input autoComplete="organization" {...f.field('organization')} /></Field>
      <Field label={t('Postal address', '邮寄地址')}><Textarea rows={2} required autoComplete="street-address" {...f.field('address')} /></Field>
      <Field label={t('Telephone', '电话')}><Input required type="tel" autoComplete="tel" {...f.field('phone')} /></Field>
      <Field label={t('Email', '邮箱')}><Input required type="email" autoComplete="email" {...f.field('email')} /></Field>
    </>
  );
}

function CounterForm({ reference }: { reference: string }) {
  const { user } = useApp(), [ref, setRef] = useState(reference);
  if (!user) return (
    <Notice tone="info" actions={<Button size="sm" to={loginUrl()}>{t('Sign in', '登录')}</Button>}>
      {t('A counter-notice comes from the creator of the game, signed in to their account. Open the link in the email we sent you, or sign in and enter the notice\'s reference.', '反通知须由游戏创作者登录账户后提交。请打开我们邮件中的链接，或登录后输入通知编号。')}
    </Notice>
  );
  if (!reference) return (
    <form className="hc-row wrap" style={{ gap: 10 }} onSubmit={(e) => { e.preventDefault(); if (ref.trim()) location.search = `?counter=${encodeURIComponent(ref.trim())}`; }}>
      <Input style={{ maxWidth: 320 }} placeholder="cn_…" value={ref} onChange={(e) => setRef(e.target.value)} aria-label={t('Notice reference', '通知编号')} />
      <Button type="submit">{t('Open', '打开')}</Button>
    </form>
  );
  return <CounterFormFor reference={reference} />;
}

function CounterFormFor({ reference }: { reference: string }) {
  const { user } = useApp(), info = useData<any>(`/copyright/notices/${encodeURIComponent(reference)}`);
  const f = useForm({ email: user?.email || '', name: '' });
  const [busy, setBusy] = useState(false), [err, setErr] = useState<ApiError | null>(null), [done, setDone] = useState<string | null>(null);
  if (info.error) return <Fail error={info.error} />;
  if (!info.data) return null;
  const n = info.data;
  if (done) return <Sent id={done}>{t('We emailed you a copy. Our copyright agent reviews it, and if it is accepted forwards it to the sender of the notice.', '我们已把副本发到你的邮箱。版权代理人审核通过后，会转交给通知的发送方。')}</Sent>;
  const submit = async (e: { preventDefault: () => void }) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { const r = await api<{ id: string }>('/copyright/counter', { body: { ...f.v, ...f.ticks, notice_id: reference } }); setDone(r.id); }
    catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const open = n.status === 'disabled' || n.status === 'court';
  return (
    <form className="hc-col" style={{ gap: 14 }} onSubmit={submit}>
      <div className="surface-sub hc-col" style={{ gap: 6, padding: 16 }} lang="en">
        <b>{n.game?.title || reference}</b>
        <span className="hc-small">{t('Notice {id}, received {date}', '通知 {id}，收到于 {date}', { id: n.id, date: date(n.received) })}</span>
        <span className="hc-small">{n.from}</span>
        <span className="hc-small" style={{ whiteSpace: 'pre-wrap' }}>{n.work}</span>
      </div>
      {n.counter?.status === 'received' ? <Notice tone="info">{t('Your counter-notice {id} is waiting for our copyright agent.', '你的反通知 {id} 正在等待版权代理人处理。', { id: n.counter.id })}</Notice>
        : !open ? <Notice tone="info">{n.status === 'countered' && n.restore_after ? t('Your counter-notice was accepted. The game can go back online on or after {date}.', '你的反通知已被接受。游戏可在 {date} 或之后重新上线。', { date: date(n.restore_after) }) : t('This notice does not hold your game offline, so there is nothing to answer.', '这条通知没有使你的游戏下线，无需回应。')}</Notice>
        : (
          <>
            <Field label={t('Material removed', '被移除的内容')} hint={t('What was removed and where it appeared before.', '被移除的是什么，之前出现在哪里。')}><Textarea rows={3} required {...f.field('material')} /></Field>
            <Contact f={f} />
            <Field label={t('Anything else (optional)', '其他说明（可选）')}><Textarea rows={2} {...f.field('explanation')} /></Field>
            <div className="hc-col" style={{ gap: 10 }}>{COUNTER_STATEMENTS.map(([k, s]) => f.tick(k, s))}</div>
            <Field label={t('Signature: type your full name', '签名：输入你的全名')}><Input required {...f.field('signature')} autoComplete="off" /></Field>
            <p className="hc-small">{t('We forward your counter-notice, including your name, address, telephone and email, to the person who sent the notice. Knowingly misrepresenting that material was removed by mistake can make you liable for damages.', '我们会把你的反通知（包括姓名、地址、电话和邮箱）转交给通知发送方。故意虚假陈述内容系被误删，可能需承担损害赔偿责任。')}</p>
            {err && <Fail error={err} />}
            <div><Button type="submit" variant="primary" loading={busy}>{t('Send counter-notice', '提交反通知')}</Button></div>
          </>
        )}
    </form>
  );
}

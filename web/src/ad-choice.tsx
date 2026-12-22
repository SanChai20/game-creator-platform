// Ad measurement, the visitor's side (docs/ad-measurement.md). Someone who arrives from one of our Reddit ads is asked,
// once, whether we may tell Reddit when they sign up, play, publish or buy. Everyone else sees nothing. Until they
// agree, the ad's click ID stays in this page's memory: no cookie, no storage, no request. No ad script is ever loaded.
import { useEffect, useState } from 'react';
import { api, Link, t, useApp } from './lib';
import { Button } from './ui';

interface Choice { active: boolean; choice?: 'yes' | 'no' | null; min_age?: number }

/** The ad click in the address this page was opened at, read once before the app moves to another page. */
const landing = (() => {
  try {
    const q = new URLSearchParams(location.search), click = q.get('rdt_cid');
    return click ? { click, source: q.get('utm_source'), medium: q.get('utm_medium'), campaign: q.get('utm_campaign'), content: q.get('utm_content') } : null;
  } catch { return null; }
})();
// a browser that asks sites not to share its data has already said no (Global Privacy Control)
const refuses = () => (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
const answer = (allow: boolean) => api('/ads/choice', { body: allow ? { allow, age_ok: true, ...landing } : { allow } });

let asked = false;
export function AdPrompt() {
  const { config, toast } = useApp();
  const [age, setAge] = useState(0), [busy, setBusy] = useState(false);
  const on = !!config.ads_choice && !!landing && !refuses();
  useEffect(() => {
    if (!on || asked) return;
    asked = true;
    api<Choice>('/ads/choice').then((c) => {
      if (!c.active) return;
      // agreed before in this browser: the new click is covered by that answer
      if (c.choice === 'yes') void api('/ads/choice', { body: { allow: true, ...landing } }).catch(() => {});
      else if (c.choice !== 'no') setAge(c.min_age || 18);
    }, () => {});
  }, [on]);
  if (!on || !age) return null;
  const say = async (allow: boolean) => {
    setBusy(true);
    try { await answer(allow); setAge(0); } catch (e) { if (allow) toast((e as Error).message, true); else setAge(0); }
    setBusy(false);
  };
  return (
    <section className="ad-ask surface-float" aria-label={t('Ad measurement', '广告效果衡量')}>
      <b>{t('Did our Reddit ad bring you here?', '你是从我们的 Reddit 广告来的吗？')}</b>
      <p className="hc-small hc-mute">
        {t('If you allow it, we tell Reddit when you create an account, first play, first publish a game or buy something, and how much you paid, so we can see which ads work. Reddit gets the ad click’s ID and a scrambled form of your email address, never your name or card details, and may use this to improve its ads. The site works the same if you say no.', '如果你允许，我们会在你创建账户、首次游玩、首次发布游戏或购买时告知 Reddit（购买时包括金额），以便了解哪些广告有效。Reddit 会收到这次广告点击的编号和经过哈希处理的邮箱地址，不会收到你的姓名或银行卡信息；Reddit 也可能用这些数据改进其广告服务。拒绝不会影响你使用网站。')}{' '}
        <Link className="hc-link" to="/legal/cookies">{t('Details, and how to change your mind', '了解详情或更改选择')}</Link>
      </p>
      <div className="ad-ask-act">
        <Button disabled={busy} onClick={() => void say(false)}>{t('No thanks', '不允许')}</Button>
        <Button disabled={busy} onClick={() => void say(true)}>{t('I’m {age} or over: allow', '我已年满 {age} 岁，允许', { age })}</Button>
      </div>
    </section>
  );
}

/** On the Cookie Policy page: what this browser or account answered, and a way to take it back. */
export function AdChoiceSetting() {
  const { config } = useApp();
  const [c, setC] = useState<Choice | null>(null), [busy, setBusy] = useState(false);
  useEffect(() => { if (config.ads_choice) api<Choice>('/ads/choice').then(setC, () => {}); }, [config.ads_choice]);
  if (!c?.active) return null;
  const stop = async () => {
    setBusy(true);
    try { await answer(false); setC({ ...c, choice: 'no' }); } catch { /* the button stays for another try */ }
    setBusy(false);
  };
  return (
    <section className="hc-col surface" style={{ gap: 12, padding: 24 }}>
      <h2 className="hc-display">{t('Your ad measurement choice', '你的广告效果衡量选择')}</h2>
      <p>{c.choice === 'yes' ? t('Allowed. We tell Reddit when you sign up, first play, first publish a game or buy something.', '已允许。你注册、首次游玩、首次发布游戏或购买时，我们会告知 Reddit。') : t('Not allowed. Nothing about you is sent to Reddit. We only ask people who arrive from one of our ads.', '未允许。我们不会向 Reddit 发送任何与你有关的信息。只有从我们的广告进入的访客才会被询问。')}</p>
      {c.choice === 'yes' && <div><Button loading={busy} onClick={() => void stop()}>{t('Stop and delete what was kept', '停止并删除已保存的信息')}</Button></div>}
    </section>
  );
}

// The legal pages linked from the footer. Their text lives in web/src/legal-text.ts (English, which governs).
import { Fragment, type ReactNode } from 'react';
import { getLang, Link, t, useApp } from '../lib';
import { OPERATOR, DEFAULT_BRAND } from '../operator';
import { currentSite } from '../site';
import { SkT, SkText } from '../ui/skeleton';
import { LEGAL_DOCS, legalText, type Block, type LegalDoc } from '../legal-text';
import { CopyrightForms } from '../copyright-forms';
export { LEGAL_DOCS, type LegalDoc };
export const legalTitle = (d: LegalDoc) => ({
  terms: t('Terms of service', '服务条款'), purchases: t('Purchase terms', '购买条款'), refunds: t('Refund policy', '退款政策'),
  content: t('Content rules', '内容规范'), creators: t('Creator agreement', '创作者协议'), payouts: t('Creator payouts', '创作者收益与付款'),
  privacy: t('Privacy policy', '隐私政策'), cookies: t('Cookies and storage', 'Cookie 与本地存储'), copyright: t('Copyright', '版权'),
}[d]);

/** The date each text takes effect. Change it whenever that text changes in a meaningful way. */
const EFFECTIVE: Record<LegalDoc, string> = {
  terms: '2026-12-11', purchases: '2026-12-11', refunds: '2026-12-11', content: '2026-12-11', creators: '2026-12-11',
  payouts: '2026-12-11', privacy: '2026-12-11', cookies: '2026-12-11', copyright: '2026-12-11',
};

/** Turns the email addresses and the operator's site inside a sentence into links. */
function linked(text: string): ReactNode {
  const parts = text.split(/([\w.+-]+@[\w-]+(?:\.[\w-]+)+|horylo\.com\b)/);
  return parts.map((p, i) => (i % 2 === 0 ? <Fragment key={i}>{p}</Fragment>
    : p.includes('@') ? <a key={i} className="hc-link" href={`mailto:${p}`}>{p}</a> : <a key={i} className="hc-link" href={OPERATOR.url} target="_blank" rel="noreferrer">{p}</a>));
}

function BlockView({ b }: { b: Block }) {
  if (typeof b === 'string') return <p>{linked(b)}</p>;
  if ('list' in b) return <ul>{b.list.map((x, i) => <li key={i}>{linked(x)}</li>)}</ul>;
  return <table className="pl-legal-table"><tbody>{b.rows.map(([k, v], i) => <tr key={i}><th scope="row">{k}</th><td>{linked(v)}</td></tr>)}</tbody></table>;
}

export function Legal({ doc }: { doc: LegalDoc }) {
  const { config } = useApp(), s = config.settings, brand = String(s.brand_name || DEFAULT_BRAND);
  const cut = Number(s.platform_fee_percent ?? 10);
  const sections = legalText(doc, {
    brand, op: OPERATOR.name, state: OPERATOR.jurisdiction, address: OPERATOR.address,
    support: String(s.support_email || OPERATOR.supportEmail), legal: OPERATOR.legalEmail,
    cut, openCut: Number(s.platform_fee_open_percent ?? cut), skillPct: Number(s.skill_fee_percent ?? 5),
    hours: Number(s.refund_window_hours ?? 24), minutes: Number(s.refund_max_play_minutes ?? 15),
    limitN: Number(s.refund_limit_count ?? 3), limitDays: Number(s.refund_limit_days ?? 30),
    chatDays: Math.max(7, Number(s.dm_keep_days) || 365),
    agent: OPERATOR.copyrightAgent, agentPhone: OPERATOR.copyrightPhone, dmcaReg: OPERATOR.dmcaRegistration,
    payoutMin: Number(s.payout_min_cents ?? 10000) / 100, holdDays: Number(s.earnings_hold_days ?? 14),
  });
  return (
    <LegalFrame doc={doc} brand={brand}>
      {getLang() !== 'en' && <p className="hc-small">{t('These legal documents are published in English, and the English text is the one that applies.', '这些法律文件以英文发布，以英文文本为准。')}</p>}
      <div lang="en" className="hc-col" style={{ gap: 'inherit' }}>
        {sections.map((sec) => (
          <section className="hc-col" style={{ gap: 12 }} key={sec.h}>
            <h2 className="hc-display">{sec.h}</h2>
            {sec.body.map((b, i) => <BlockView key={i} b={b} />)}
          </section>
        ))}
      </div>
      {doc === 'copyright' && <CopyrightForms />}
    </LegalFrame>
  );
}

export function LegalSkeleton({ doc, brand }: { doc: LegalDoc; brand?: string }) {
  return (
    <LegalFrame doc={doc} brand={brand || DEFAULT_BRAND} pending>
      {[0, 1, 2].map((n) => (
        <section className="hc-col" style={{ gap: 12 }} key={n}>
          <h2 className="hc-display"><SkT w="min(260px, 70%)" /></h2>
          <SkText lines={n === 0 ? 3 : 4} />
        </section>
      ))}
    </LegalFrame>
  );
}

function LegalFrame({ doc, brand, pending, children }: { doc: LegalDoc; brand: string; pending?: boolean; children: ReactNode }) {
  const isPlay = currentSite() === 'play', op = OPERATOR.name, state = OPERATOR.jurisdiction;

  return (
    <div className="hc-col" style={{ gap: isPlay ? 'var(--section-gap)' : 28 }} aria-busy={pending}>
      {isPlay ? (
        <section className="pl-hero">
          <h1 className="hc-display">{legalTitle(doc)}</h1>
          <p>{t('Effective date: {date}', '生效日期：{date}', { date: EFFECTIVE[doc] })} · {linked(t('{brand} is developed and operated by {op}, a {state} limited liability company (horylo.com).', '{brand} 由 {op}（一家 {state} 州有限责任公司，horylo.com）开发和运营。', { brand, op, state }))}</p>
        </section>
      ) : (
        <div className="ap-head">
          <div>
            <h1>{legalTitle(doc)}</h1>
            <p>{t('Effective date: {date}', '生效日期：{date}', { date: EFFECTIVE[doc] })} · {linked(t('{brand} is developed and operated by {op}, a {state} limited liability company (horylo.com).', '{brand} 由 {op}（一家 {state} 州有限责任公司，horylo.com）开发和运营。', { brand, op, state }))}</p>
          </div>
        </div>
      )}

      <div className="pl-legal">
        <nav aria-label={t('Legal', '法律信息')}>
          {LEGAL_DOCS.map((d) => (
            <Link key={d} to={`/legal/${d}`} aria-current={d === doc ? 'page' : undefined}>
              {legalTitle(d)}
            </Link>
          ))}
        </nav>
        <article className="pl-prose">{children}</article>
      </div>
    </div>
  );
}

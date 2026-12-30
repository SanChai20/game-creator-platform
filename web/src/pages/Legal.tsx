// The legal pages linked from the footer. The English text lives in web/src/legal-text.ts and prevails; readers in
// another site language see the faithful translation in web/src/legal/<lang>.ts, and can switch to the English.
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { DEFAULT_PLATFORM_FEE_OPEN_PERCENT, DEFAULT_PLATFORM_FEE_PERCENT, DEFAULT_SKILL_FEE_PERCENT, sellerCountries } from '../../../src/contracts/commerce.ts';
import { Link, t, useApp, useLang } from '../lib';
import { langTag, type Lang } from '../i18n/langs';
import { OPERATOR, DEFAULT_BRAND } from '../operator';
import { currentSite } from '../site';
import { SkT, SkText } from '../ui/skeleton';
import { LEGAL_DOCS, legalText, type Block, type LegalDoc } from '../legal-text';
import { hasLegalText, loadLegalText, type LegalTextFn } from '../legal';
import { CopyrightForms } from '../copyright-forms';
import { AdChoiceSetting } from '../ad-choice';
import { legalTitle } from '../legal-title';
export { LEGAL_DOCS, legalTitle, type LegalDoc };

/** The date each text takes effect. Change it whenever that text changes in a meaningful way. */
const EFFECTIVE: Record<LegalDoc, string> = {
  terms: '2026-12-22', purchases: '2026-12-22', refunds: '2026-12-22', content: '2026-12-22', creators: '2026-12-22',
  payouts: '2026-12-22', privacy: '2026-12-22', cookies: '2026-12-22', copyright: '2026-12-11',
};

/** Country codes as names in the text's language, joined into a list. */
function countryNames(codes: string[], lang: Lang): string {
  const tag = langTag(lang);
  let names = codes;
  try { const dn = new Intl.DisplayNames([tag], { type: 'region' }); names = codes.map((c) => dn.of(c) || c); } catch { /* codes */ }
  names = [...names].sort((a, b) => a.localeCompare(b, tag));
  try { return new Intl.ListFormat(tag, { style: 'long', type: 'conjunction' }).format(names); } catch { return names.join(', '); }
}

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
  const { config } = useApp(), s = config.settings, brand = String(s.brand_name || DEFAULT_BRAND), lang = useLang();
  // The translation for the reader's language, loaded on demand; English while it loads fails, or when the reader asks.
  const [tr, setTr] = useState<{ lang: string; fn: LegalTextFn } | null>(null), [english, setEnglish] = useState(false);
  const translated = hasLegalText(lang) && !english;
  useEffect(() => {
    if (!hasLegalText(lang) || tr?.lang === lang) return;
    let live = true;
    loadLegalText(lang).then((fn) => live && setTr({ lang, fn }), () => live && setTr({ lang, fn: legalText }));
    return () => { live = false; };
  }, [lang, tr?.lang]);
  const fn = !translated ? legalText : tr?.lang === lang ? tr.fn : null;
  const textLang: Lang = fn === legalText ? 'en' : lang;
  const cut = Number(s.platform_fee_percent ?? DEFAULT_PLATFORM_FEE_PERCENT);
  const sections = fn?.(doc, {
    brand, op: OPERATOR.name, state: OPERATOR.jurisdiction, address: OPERATOR.address,
    support: String(s.support_email || OPERATOR.supportEmail), legal: OPERATOR.legalEmail,
    cut, openCut: Number(s.platform_fee_open_percent ?? DEFAULT_PLATFORM_FEE_OPEN_PERCENT), skillPct: Number(s.skill_fee_percent ?? DEFAULT_SKILL_FEE_PERCENT),
    hours: Number(s.refund_window_hours ?? 24), minutes: Number(s.refund_max_play_minutes ?? 15),
    limitN: Number(s.refund_limit_count ?? 3), limitDays: Number(s.refund_limit_days ?? 30),
    chatDays: Math.max(7, Number(s.dm_keep_days) || 365),
    agent: OPERATOR.copyrightAgent, agentPhone: OPERATOR.copyrightPhone, dmcaReg: OPERATOR.dmcaRegistration,
    sellerCountries: countryNames(sellerCountries(s.seller_countries), textLang),
  });
  return (
    <LegalFrame doc={doc} brand={brand} pending={!sections}>
      {lang !== 'en' && (
        <p className="hc-small">
          {t('This is a translation of the English text and has the same meaning. If the two ever differ, the English text applies.', '本页为英文文本的译本，含义与英文文本相同。如两者有任何不一致，以英文文本为准。')}{' '}
          <button type="button" className="hc-link hc-small" onClick={() => setEnglish(!english)}>{english ? t('Show the translation', '显示译文') : t('Show the English text', '显示英文原文')}</button>
        </p>
      )}
      {sections ? (
        <div lang={fn === legalText ? 'en' : langTag(lang)} className="hc-col" style={{ gap: 'inherit' }}>
          {sections.map((sec) => (
            <section className="hc-col" style={{ gap: 12 }} key={sec.h}>
              <h2 className="hc-display">{sec.h}</h2>
              {sec.body.map((b, i) => <BlockView key={i} b={b} />)}
            </section>
          ))}
        </div>
      ) : <LegalSections />}
      {doc === 'copyright' && <CopyrightForms />}
      {doc === 'cookies' && <AdChoiceSetting />}
    </LegalFrame>
  );
}

function LegalSections() {
  return <>{[0, 1, 2].map((n) => (
    <section className="hc-col" style={{ gap: 12 }} key={n}>
      <h2 className="hc-display"><SkT w="min(260px, 70%)" /></h2>
      <SkText lines={n === 0 ? 3 : 4} />
    </section>
  ))}</>;
}

export function LegalSkeleton({ doc, brand }: { doc: LegalDoc; brand?: string }) {
  const lang = useLang();
  return (
    <LegalFrame doc={doc} brand={brand || DEFAULT_BRAND} pending>
      {lang !== 'en' && (
        <p className="hc-small">
          {t('This is a translation of the English text and has the same meaning. If the two ever differ, the English text applies.', '本页为英文文本的译本，含义与英文文本相同。如两者有任何不一致，以英文文本为准。')}{' '}
          <span className="hc-link hc-small">{t('Show the English text', '显示英文原文')}</span>
        </p>
      )}
      <LegalSections />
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

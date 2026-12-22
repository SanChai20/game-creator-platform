// The translated legal pages (web/src/legal/*.ts) must say exactly what the English text (web/src/legal-text.ts) says.
// A test cannot judge wording, but it can catch drift: every translation has the same sections, paragraphs, list items
// and table rows as the English, every number and every name, address and email the English block uses, and the
// admin-controlled numbers flow through the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEGAL_DOCS, legalText } from '../web/src/legal-text.ts';
import { LEGAL_LANGS, loadLegalText } from '../web/src/legal/index.ts';

const base = { brand: 'HearthCade', op: 'Horylo LLC', state: 'Wyoming', address: '30 N Gould St, Ste N, Sheridan, WY 82801, United States', support: 'support@example.com', legal: 'legal@example.com', agent: 'Copyright Agent, Horylo LLC', agentPhone: '+852 5274 7611', dmcaReg: 'DMCA-1089284', sellerCountries: 'Payopia, Creatoria' };
const VARS = [
  { ...base, cut: 10, openCut: 5, skillPct: 5, hours: 24, minutes: 15, limitN: 3, limitDays: 30, chatDays: 365 },
  { ...base, cut: 12, openCut: 12, skillPct: 6, hours: 36, minutes: 20, limitN: 0, limitDays: 45, chatDays: 90 },
  { ...base, cut: 15, openCut: 8, skillPct: 7, hours: 72, minutes: 11, limitN: 4, limitDays: 60, chatDays: 7 },
];
const kind = (b) => (typeof b === 'string' ? 'p' : 'list' in b ? `list:${b.list.length}` : `rows:${b.rows.length}`);
const text = (b) => (typeof b === 'string' ? b : 'list' in b ? b.list.join('\n') : b.rows.flat().join('\n'));
const nums = (s) => (s.match(/\d+(?:\.\d+)?/g) || []).sort().join(' ');

test('every site language has a legal translation', () => {
  assert.deepEqual([...LEGAL_LANGS].sort(), ['es', 'ja', 'ko', 'zh', 'zh-TW']);
});

for (const lang of LEGAL_LANGS) {
  test(`${lang} legal pages match the English text`, async () => {
    const tr = await loadLegalText(lang);
    for (const v of VARS) for (const doc of LEGAL_DOCS) {
      const en = legalText(doc, v), xx = tr(doc, v), at = `${lang} ${doc}`;
      assert.equal(xx.length, en.length, `${at}: section count`);
      en.forEach((sec, i) => {
        const t = xx[i], where = `${at} §${i + 1} "${sec.h}"`;
        assert.equal(nums(t.h), nums(sec.h), `${where}: numbers in the heading`);
        assert.deepEqual(t.body.map(kind), sec.body.map(kind), `${where}: paragraphs, lists and tables`);
        sec.body.forEach((b, j) => {
          const e = text(b), x = text(t.body[j]);
          assert.equal(nums(x), nums(e), `${where} block ${j + 1}: numbers\n  en: ${e}\n  ${lang}: ${x}`);
          for (const k of ['brand', 'op', 'address', 'support', 'legal', 'agent', 'agentPhone', 'dmcaReg', 'sellerCountries']) {
            const n = e.split(v[k]).length - 1;
            if (n) assert.ok(x.includes(v[k]), `${where} block ${j + 1}: ${k} missing\n  ${lang}: ${x}`);
          }
        });
      });
    }
  });
}

test('legal documents across all 6 languages enforce 100% individual-only platform, exclude W-8BEN-E, and name no vendors', async () => {
  const v = VARS[0];
  const all = [['en', legalText], ...await Promise.all(LEGAL_LANGS.map(async (l) => [l, await loadLegalText(l)]))];
  const NO_COMPANY_FREE = /may develop and publish free games|may publish free games|publish free games only|act for an organisation|act for an authorised organisation|仅可开发并发布免费游戏|僅可開發並發布免費遊戲|仅可发布免费游戏|僅可發布免費遊戲|代表某一组织行事|代表某一組織行事|免费游戏的创作者.*组织或法律实体|免費遊戲的創作者.*組織或法律實體|無料ゲームの開発および公開のみ|無料ゲームの公開のみ|組織のために行為する|権限を付与された組織または法人|무료 게임의 개발과 게시만|무료 게임만 게시|단체를 대리하는 경우|단체 또는 법인을 대리|solo pueden desarrollar y publicar juegos gratuitos|solo pueden publicar juegos gratuitos|actúa en nombre de una organización|actuar en nombre de una organización/i;
  for (const [lang, fn] of all) {
    for (const doc of LEGAL_DOCS) {
      const full = fn(doc, v).map((s) => `${s.h}\n${s.body.map(text).join('\n')}`).join('\n');
      assert.doesNotMatch(full, /W-8BEN-E/i, `${lang} ${doc} must not mention W-8BEN-E`);
      assert.doesNotMatch(full, /\b(Stripe|Wise|Radar)\b/, `${lang} ${doc} must not name payment/payout vendors`);
      assert.doesNotMatch(full, NO_COMPANY_FREE, `${lang} ${doc} must not permit companies/organisations to publish free games or hold accounts`);
    }
    const creatorsFull = fn('creators', v).map((s) => s.body.map(text).join('\n')).join('\n');
    // the payment provider collects tax details and issues the forms, so no tax form is asked for here
    for (const doc of LEGAL_DOCS) {
      const full = fn(doc, v).map((s) => s.body.map(text).join('\n')).join('\n');
      assert.doesNotMatch(full, /W-9|W-8/, `${lang} ${doc} must not ask for a tax form`);
      assert.doesNotMatch(full, /\bGBP\b|\bCNY\b|£/, `${lang} ${doc} must not name the old currency`);
    }
    assert.doesNotMatch(creatorsFull, /person or legal entity|individual or a business|in the business's name|个人或法律实体|个人还是企业|個人或法律實體|個人還是企業|個人または法人|個人か事業者か|개인 또는 법인|개인인지 사업자인지|persona o entidad jurídica|persona física o empresa/i, `${lang} creators must not permit corporate/business payees`);
    const payoutsFull = fn('payouts', v).map((s) => s.body.map(text).join('\n')).join('\n');
    assert.doesNotMatch(payoutsFull, /individual or business|your business's name|个人还是企业|您企业名义|個人還是企業|您企業名義|個人か事業者か|事業者名義の口座|개인인지 사업자인지|사업체 명의|persona física o una empresa|nombre de su empresa/i, `${lang} payouts must not permit corporate/business payees`);
  }
});

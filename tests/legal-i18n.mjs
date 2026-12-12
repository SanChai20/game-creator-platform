// The translated legal pages (web/src/legal/*.ts) must say exactly what the English text (web/src/legal-text.ts) says.
// A test cannot judge wording, but it can catch drift: every translation has the same sections, paragraphs, list items
// and table rows as the English, every number and every name, address and email the English block uses, and the
// admin-controlled numbers flow through the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEGAL_DOCS, legalText } from '../web/src/legal-text.ts';
import { LEGAL_LANGS, loadLegalText } from '../web/src/legal/index.ts';

const base = { brand: 'HearthCade', op: 'Horylo LLC', state: 'Wyoming', address: '30 N Gould St, Ste N, Sheridan, WY 82801, United States', support: 'support@example.com', legal: 'legal@example.com', agent: 'Copyright Agent, Horylo LLC', agentPhone: '+852 5274 7611', dmcaReg: 'DMCA-1089284', saleCountries: 'Saleland, Buyria', payoutCountries: 'Payopia, Creatoria' };
const VARS = [
  { ...base, cut: 15, openCut: 8, skillPct: 15, hours: 24, minutes: 15, limitN: 3, limitDays: 30, chatDays: 365, payoutMin: 100, holdDays: 14 },
  { ...base, cut: 12, openCut: 12, skillPct: 6, hours: 36, minutes: 20, limitN: 0, limitDays: 45, chatDays: 90, payoutMin: 25.5, holdDays: 1 },
  { ...base, cut: 15, openCut: 8, skillPct: 7, hours: 72, minutes: 11, limitN: 4, limitDays: 60, chatDays: 7, payoutMin: 50, holdDays: 21 },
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
          for (const k of ['brand', 'op', 'address', 'support', 'legal', 'agent', 'agentPhone', 'dmcaReg', 'saleCountries', 'payoutCountries']) {
            const n = e.split(v[k]).length - 1;
            if (n) assert.ok(x.includes(v[k]), `${where} block ${j + 1}: ${k} missing\n  ${lang}: ${x}`);
          }
        });
      });
    }
  });
}

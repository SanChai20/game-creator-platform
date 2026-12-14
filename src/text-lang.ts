// Which of the site's languages a piece of player text is written in, read from the text itself (never from the
// writer's site language: a player on the 简体中文 site may write in Japanese), and whether a machine translation of it
// looks like a translation. Pure and without imports, so tests and the web build can use it.
//
// Used by review translation (src/review-translate.ts): the game page offers "Translate" under a review only when the
// review's language differs from the reader's.

/** A site language, 'und' when the text has words but not in one we can tell, '' when there is nothing to translate. */
export type TextLang = 'en' | 'zh' | 'zh-TW' | 'ja' | 'ko' | 'es' | 'und' | '';

const KANA = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/g;
const HANGUL = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN = /[A-Za-z\u00c0-\u024f]/g;
const LETTER = /\p{L}/gu;
const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;

// Characters written differently in Simplified and Traditional Chinese, pair by pair (the commonest in reviews).
const SIMP = '这个们来时为说国会过对发经还没现动进开关问题么样里后东车长门见气马头话边间听书业买卖电机乐写认让请记饭钱钟难欢爱学习体验画网优态单战斗剧场觉设计声应该给错误级关卡页简图从实总线联连级钮复杂担虽数轻较节帮奖励';
const TRAD = '這個們來時為說國會過對發經還沒現動進開關問題麼樣裡後東車長門見氣馬頭話邊間聽書業買賣電機樂寫認讓請記飯錢鐘難歡愛學習體驗畫網優態單戰鬥劇場覺設計聲應該給錯誤級關卡頁簡圖從實總線聯連級鈕複雜擔雖數輕較節幫獎勵';
const SIMP_ONLY = new Set([...SIMP].filter((ch, i) => ch !== [...TRAD][i]));
const TRAD_ONLY = new Set([...TRAD].filter((ch, i) => ch !== [...SIMP][i]));

const EN = new Set('the and is it this that to of you your but not was for with very so my me are have has just really game games fun great good love like play played its it\'s i\'m dont don\'t can can\'t would could too all there they what when if or be an on in at no yes much more than best ever worth bad boring hard easy'.split(' '));
const ES = new Set('el la los las de del que y es un una en no muy pero por para lo me mi se con al está esta este juego juegos bueno buena malo gracias también más mejor pero como todo nada porque cuando hay tiene son fue divertido difícil fácil'.split(' '));
// other Latin-script languages, so a French or Portuguese review is not taken for Spanish or English
const OTHER = new Set('le les des du est une très mais pour avec pas jeu je c\'est das ist und nicht ein eine sehr aber spiel ich o os um uma muito mas não jogo é você também il gioco molto non che è'.split(' '));

export interface ScriptCounts { kana: number; hangul: number; han: number; latin: number; other: number }
export function scriptCounts(text: string): ScriptCounts {
  const s = String(text || '').replace(URL_RE, ' ');
  const n = (re: RegExp) => (s.match(re) || []).length;
  const kana = n(KANA), hangul = n(HANGUL), han = n(HAN), latin = n(LATIN);
  return { kana, hangul, han, latin, other: Math.max(0, n(LETTER) - kana - hangul - han - latin) };
}

/** Simplified or Traditional, by the characters that differ; Simplified when none do. */
function chineseOf(text: string): 'zh' | 'zh-TW' {
  let s = 0, t = 0;
  for (const ch of text) { if (SIMP_ONLY.has(ch)) s++; else if (TRAD_ONLY.has(ch)) t++; }
  return t > s ? 'zh-TW' : 'zh';
}

function latinOf(text: string): TextLang {
  const words = String(text).toLowerCase().replace(URL_RE, ' ').match(/[a-z\u00c0-\u024f']+/g) || [];
  let en = 0, es = 0, other = 0;
  for (const w of words) { if (EN.has(w)) en++; if (ES.has(w)) es++; if (OTHER.has(w)) other++; }
  es += (String(text).match(/[ñ¿¡]/gi) || []).length * 2;
  if (other > en && other > es) return 'und';
  if (en > es) return 'en';
  if (es > en) return 'es';
  // "GG", "10/10 lol": a few words that are no language in particular are not worth a Translate button
  return en === 0 && words.length <= 3 ? '' : 'und';
}

/** The language of a review, from its own words. A CJK character carries about as much as three Latin letters. */
export function detectTextLang(text: string): TextLang {
  const c = scriptCounts(text);
  const cjk = c.han + c.kana, latin = c.latin / 3, other = c.other / 3;
  if (!cjk && !c.hangul && !c.latin && !c.other) return '';
  const top = Math.max(cjk, c.hangul, latin, other);
  if (top === cjk) {
    // Japanese uses kana, hiragana above all, in nearly every sentence; a Chinese review naming a Japanese title has a few
    // katakana and at most a stray の
    const hira = (String(text).match(/[\u3041-\u309f]/g) || []).length;
    if (hira >= 2 || c.kana * 5 >= cjk) return 'ja';
    return chineseOf(text);
  }
  if (top === c.hangul) return 'ko';
  if (top === latin) return latinOf(text);
  return 'und';
}

/** Whether a reader of `reader` needs a Translate button for text detected as `src`. 简体 and 繁體 count as different. */
export const needsTranslation = (src: TextLang | null | undefined, reader: string) => !!src && src !== reader;

/** About how many English words the text says: Latin words count one, a CJK or Hangul character about 0.6. */
function units(text: string) {
  const c = scriptCounts(text);
  const words = (String(text).replace(URL_RE, ' ').match(/[A-Za-z\u00c0-\u024f\p{Script=Cyrillic}']+/gu) || []).length;
  return words + (c.han + c.kana + c.hangul) * 0.6;
}
const urls = (text: string) => (String(text).match(URL_RE) || []).map((u) => u.toLowerCase());

/**
 * A model's answer reduced to the translation, or null when it does not look like a translation of `src` into
 * `target`: empty, in the wrong script, far shorter or longer than the original (a model that obeyed an instruction in
 * the review, such as "reply only OK", answers with a word or two), or with a link the original did not have.
 */
export function cleanTranslation(src: string, answer: string, target: string): string | null {
  let t = String(answer || '').trim().replace(/^<\/?(review|text)>\s*/i, '').replace(/\s*<\/(review|text)>$/i, '').trim();
  const quoted = /^["“「『].*["”」』]$/s;
  if (quoted.test(t) && !quoted.test(src.trim())) t = t.slice(1, -1).trim();
  if (!t || t.length > Math.max(400, src.length * 5)) return null;
  const c = scriptCounts(t), cjk = c.han + c.kana;
  const total = cjk + c.hangul + c.latin / 3 + c.other / 3;
  if (total > 0) {
    const share = (n: number) => n / total;
    if (target === 'ko' && share(c.hangul) < 0.4) return null;
    if (target === 'ja' && (share(cjk) < 0.4 || (cjk >= 10 && c.kana === 0))) return null;
    if ((target === 'zh' || target === 'zh-TW') && (share(c.han) < 0.4 || c.kana * 10 > c.han || c.hangul > 0)) return null;
    if ((target === 'en' || target === 'es') && share(c.latin / 3) < 0.4) return null;
  }
  const u = units(src);
  if (u >= 6) { const r = units(t) / u; if (r < 0.35 || r > 3.5) return null; }
  const known = new Set(urls(src));
  if (urls(t).some((x) => !known.has(x))) return null;
  return t;
}

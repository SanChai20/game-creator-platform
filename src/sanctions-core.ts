// US sanctions screening, the pure part (src/sanctions.ts does the storage, the daily refresh and the holds).
//
// The lists are OFAC's own files: the SDN list and the consolidated (non-SDN) lists, as the comma-separated exports of
// the Sanctions List Service (a primary file, an alias file and an address file each). Each entry becomes one record per
// name (the primary name and every alias) with the countries the entry is tied to: address countries, nationality,
// citizenship, place of birth and registration, read from the files.
//
// A name on its own is never enough (owner's decision, 2026-12-13): common names are shared by many people. A creator is
// paused for an admin's review only when a name of theirs matches a listed name closely (every word of the shorter name,
// at least two words, small spelling or accent differences only) AND a country of theirs (where they live, where their
// payout account is) is one the entry is tied to. A close name with another country, or with no country on the entry, is
// only recorded for an admin to look at; it does not pause anything. Nothing is ever rejected automatically.

export type EntryType = 'individual' | 'entity';
/** OFAC's SDN and non-SDN (consolidated) lists; the Commerce Department's Entity List and Denied Persons List (BIS). */
export type ListCode = 'SDN' | 'CONS' | 'EL' | 'DPL';
/** 'any': a Commerce entry that does not say whether it is a person or an organisation, screened against both. */
export interface ListedName { uid: string; list: ListCode; etype: EntryType | 'any'; name: string; norm: string; countries: string; programs: string; primary: string }
export interface Match { name: ListedName; screened: string; score: number; countryMatch: boolean; level: 'review' | 'logged' }

// ---- names ------------------------------------------------------------------------------------------------------------

/** Non-name noise words: titles, English conjunctions, and company legal forms. */
const NOISE_DROP = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'sir', 'sheikh', 'shaikh', 'haji', 'hajji', 'and', 'the', 'of',
  'ltd', 'limited', 'llc', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'plc', 'gmbh', 'ag', 'sa', 'sarl', 'srl', 'bv', 'nv', 'oy', 'ab', 'as', 'jsc', 'ojsc', 'pjsc', 'cjsc', 'ooo', 'oao', 'zao', 'pao', 'llp', 'lp', 'fze', 'fzco', 'fzc', 'pte', 'pty', 'sdn', 'bhd', 'kg', 'group', 'holding', 'holdings']);
/** Joining particles that are dropped when 2+ distinctive tokens remain, but preserved when they are part of short
 *  surnames or given names (e.g. "Le Van An", "Yi Du", "Van De La Co"). */
const PARTICLES = new Set(['al', 'el', 'bin', 'ibn', 'bint', 'ben', 'abu', 'abd', 'de', 'del', 'della', 'der', 'den', 'van', 'von', 'da', 'di', 'du', 'dos', 'das', 'la', 'le', 'y']);
/** Words that do not identify anyone on their own: titles, joining particles, company forms. */
const NOISE = new Set([...NOISE_DROP, ...PARTICLES]);

/** Extended Latin letters that NFKD does not decompose into ASCII (Turkish, Azerbaijani, Polish, Nordic, Slavic, etc.). */
const LATIN_FOLD: Record<string, string> = {
  'ß': 'ss', 'ẞ': 'ss', 'æ': 'ae', 'Æ': 'ae', 'œ': 'oe', 'Œ': 'oe',
  'ø': 'o', 'Ø': 'o', 'ɵ': 'o', 'Ɵ': 'o', 'ɔ': 'o', 'Ɔ': 'o',
  'ł': 'l', 'Ł': 'l', 'đ': 'd', 'Đ': 'd', 'ð': 'd', 'Ð': 'd', 'ɗ': 'd', 'Ɗ': 'd', 'ɖ': 'd', 'Ɖ': 'd',
  'ı': 'i', 'İ': 'i', 'ɨ': 'i', 'Ɨ': 'i',
  'ə': 'a', 'Ə': 'a', 'ⱥ': 'a', 'Ⱥ': 'a',
  'þ': 'th', 'Þ': 'th', 'ħ': 'h', 'Ħ': 'h', 'ŋ': 'ng', 'Ŋ': 'ng',
  'ŧ': 't', 'Ŧ': 't', 'ʈ': 't', 'Ʈ': 't', 'ⱦ': 't', 'Ⱦ': 't',
  'ĸ': 'k', 'ƙ': 'k', 'Ƙ': 'k', 'ƒ': 'f', 'Ƒ': 'f', 'ƣ': 'gh', 'Ƣ': 'gh',
  'ƶ': 'z', 'Ƶ': 'z', 'ɓ': 'b', 'Ɓ': 'b', 'ƴ': 'y', 'Ƴ': 'y', 'ɏ': 'y', 'Ɏ': 'y',
  'ɛ': 'e', 'Ɛ': 'e', 'ɇ': 'e', 'Ɇ': 'e', 'ʋ': 'v', 'Ʋ': 'v', 'ɣ': 'g', 'Ɣ': 'g',
  'ɲ': 'n', 'Ɲ': 'n', 'ɽ': 'r', 'Ɽ': 'r', 'ɍ': 'r', 'Ɍ': 'r', 'ȼ': 'c', 'Ȼ': 'c', 'ʉ': 'u', 'Ʉ': 'u',
  'ɂ': '', 'Ɂ': '',
};
const LATIN_FOLD_RE = new RegExp(`[${Object.keys(LATIN_FOLD).join('')}]`, 'g');

/** Lower case ASCII words: combining marks dropped, extended Latin folded to ASCII, punctuation/hyphens split words. */
export function normalize(s: string): string {
  return String(s || '').normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(LATIN_FOLD_RE, (ch) => LATIN_FOLD[ch] ?? ch)
    .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/** True when a string contains any letter outside the Latin script (after NFKD decomposition). */
export function hasNonLatin(s: string | null | undefined): boolean {
  const t = String(s || '').trim();
  return !!t && /(?![\p{Script=Latin}])\p{L}/u.test(t.normalize('NFKD'));
}

// ---- non-Latin transliteration (D2) ----------------------------------------------------------------------------------

export interface TransliterationResult {
  text: string;
  script: string;
  transliterated: boolean;
  testable: boolean;
}

const CYRILLIC_MAP: Record<string, string> = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo', 'ж': 'zh', 'з': 'z', 'и': 'i',
  'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't',
  'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch', 'ъ': '', 'ы': 'y', 'ь': '',
  'э': 'e', 'ю': 'yu', 'я': 'ya',
  // Ukrainian, Belarusian, Serbian, Macedonian, Bulgarian extensions
  'є': 'ye', 'і': 'i', 'ї': 'yi', 'ґ': 'g', 'ў': 'w', 'ђ': 'dj', 'ј': 'j', 'љ': 'lj', 'њ': 'nj', 'ћ': 'c', 'џ': 'dz', 'ѕ': 'dz', 'ѓ': 'gj', 'ќ': 'kj',
};

const GREEK_DIGRAPHS: [string, string][] = [
  ['ου', 'ou'], ['αυ', 'av'], ['ευ', 'ev'], ['ηυ', 'iv'], ['αι', 'ai'], ['ει', 'ei'], ['οι', 'oi'], ['υι', 'yi'],
  ['μπ', 'b'], ['ντ', 'd'], ['γκ', 'g'], ['γγ', 'ng'], ['τσ', 'ts'], ['τζ', 'tz'],
];
const GREEK_MAP: Record<string, string> = {
  'α': 'a', 'β': 'v', 'γ': 'g', 'δ': 'd', 'ε': 'e', 'ζ': 'z', 'η': 'i', 'θ': 'th', 'ι': 'i', 'κ': 'k',
  'λ': 'l', 'μ': 'm', 'ν': 'n', 'ξ': 'x', 'ο': 'o', 'π': 'p', 'ρ': 'r', 'σ': 's', 'ς': 's', 'τ': 't',
  'υ': 'y', 'φ': 'f', 'χ': 'ch', 'ψ': 'ps', 'ω': 'o',
};

const ARABIC_MAP: Record<string, string> = {
  'ا': 'a', 'أ': 'a', 'إ': 'i', 'آ': 'a', 'ٱ': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'j', 'ح': 'h',
  'خ': 'kh', 'د': 'd', 'ذ': 'dh', 'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't',
  'ظ': 'z', 'ع': 'a', 'غ': 'gh', 'ف': 'f', 'ق': 'q', 'ك': 'k', 'ک': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n',
  'ه': 'h', 'ة': 'a', 'و': 'w', 'ؤ': 'u', 'ي': 'y', 'ى': 'a', 'ی': 'y', 'ئ': 'y', 'ء': '',
  'پ': 'p', 'چ': 'ch', 'ژ': 'zh', 'گ': 'g', 'ڤ': 'v',
};

const HANGUL_L = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const HANGUL_V = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const HANGUL_T = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'l', 'l', 'l', 'l', 'l', 'l', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
const HANGUL_JAMO: Record<string, string> = {
  'ㄱ': 'g', 'ㄲ': 'kk', 'ㄴ': 'n', 'ㄷ': 'd', 'ㄸ': 'tt', 'ㄹ': 'r', 'ㅁ': 'm', 'ㅂ': 'b', 'ㅃ': 'pp', 'ㅅ': 's', 'ㅆ': 'ss', 'ㅇ': '', 'ㅈ': 'j', 'ㅉ': 'jj', 'ㅊ': 'ch', 'ㅋ': 'k', 'ㅌ': 't', 'ㅍ': 'p', 'ㅎ': 'h',
  'ㅏ': 'a', 'ㅐ': 'ae', 'ㅑ': 'ya', 'ㅒ': 'yae', 'ㅓ': 'eo', 'ㅔ': 'e', 'ㅕ': 'yeo', 'ㅖ': 'ye', 'ㅗ': 'o', 'ㅘ': 'wa', 'ㅙ': 'wae', 'ㅚ': 'oe', 'ㅛ': 'yo', 'ㅜ': 'u', 'ㅝ': 'wo', 'ㅞ': 'we', 'ㅟ': 'wi', 'ㅠ': 'yu', 'ㅡ': 'eu', 'ㅢ': 'ui', 'ㅣ': 'i',
};

// Hepburn romanization for Hiragana & Katakana (including small-yoon digraphs and Katakana foreign combinations)
const KANA_DIGRAPHS: Record<string, string> = {
  'きゃ': 'kya', 'きゅ': 'kyu', 'きょ': 'kyo', 'しゃ': 'sha', 'しゅ': 'shu', 'しょ': 'sho',
  'ちゃ': 'cha', 'ちゅ': 'chu', 'ちょ': 'cho', 'にゃ': 'nya', 'にゅ': 'nyu', 'にょ': 'nyo',
  'ひゃ': 'hya', 'ひゅ': 'hyu', 'ひょ': 'hyo', 'みゃ': 'mya', 'みゅ': 'myu', 'みょ': 'myo',
  'りゃ': 'rya', 'りゅ': 'ryu', 'りょ': 'ryo', 'ぎゃ': 'gya', 'ぎゅ': 'gyu', 'ぎょ': 'gyo',
  'じゃ': 'ja', 'じゅ': 'ju', 'じょ': 'jo', 'ぢゃ': 'ja', 'ぢゅ': 'ju', 'ぢょ': 'jo',
  'びゃ': 'bya', 'びゅ': 'byu', 'びょ': 'byo', 'ぴゃ': 'pya', 'ぴゅ': 'pyu', 'ぴょ': 'pyo',
  'ふぁ': 'fa', 'ふぃ': 'fi', 'ふぇ': 'fe', 'ふぉ': 'fo', 'てぃ': 'ti', 'でぃ': 'di', 'うぃ': 'wi', 'うぇ': 'we', 'うぉ': 'wo', 'ゔぁ': 'va', 'ゔぃ': 'vi', 'ゔぇ': 've', 'ゔぉ': 'vo',
  'しぇ': 'she', 'じぇ': 'je', 'ちぇ': 'che', 'つぁ': 'tsa', 'つぃ': 'tsi', 'つぇ': 'tse', 'つぉ': 'tso', 'とぅ': 'tu', 'どぅ': 'du',
};
const KANA_MAP: Record<string, string> = {
  'あ': 'a', 'い': 'i', 'う': 'u', 'え': 'e', 'お': 'o', 'ぁ': 'a', 'ぃ': 'i', 'ぅ': 'u', 'ぇ': 'e', 'ぉ': 'o',
  'か': 'ka', 'き': 'ki', 'く': 'ku', 'け': 'ke', 'こ': 'ko', 'さ': 'sa', 'し': 'shi', 'す': 'su', 'せ': 'se', 'そ': 'so',
  'た': 'ta', 'ち': 'chi', 'つ': 'tsu', 'て': 'te', 'と': 'to', 'な': 'na', 'に': 'ni', 'ぬ': 'nu', 'ね': 'ne', 'の': 'no',
  'は': 'ha', 'ひ': 'hi', 'ふ': 'fu', 'へ': 'he', 'ほ': 'ho', 'ま': 'ma', 'み': 'mi', 'む': 'mu', 'め': 'me', 'も': 'mo',
  'や': 'ya', 'ゆ': 'yu', 'よ': 'yo', 'ゃ': 'ya', 'ゅ': 'yu', 'ょ': 'yo',
  'ら': 'ra', 'り': 'ri', 'る': 'ru', 'れ': 're', 'ろ': 'ro',
  'わ': 'wa', 'ゐ': 'wi', 'ゑ': 'we', 'を': 'wo', 'ん': 'n',
  'が': 'ga', 'ぎ': 'gi', 'ぐ': 'gu', 'げ': 'ge', 'ご': 'go', 'ざ': 'za', 'じ': 'ji', 'ず': 'zu', 'ぜ': 'ze', 'ぞ': 'zo',
  'だ': 'da', 'ぢ': 'ji', 'づ': 'zu', 'で': 'de', 'ど': 'do',
  'ば': 'ba', 'び': 'bi', 'ぶ': 'bu', 'べ': 'be', 'ぼ': 'bo', 'ぱ': 'pa', 'ぴ': 'pi', 'ぷ': 'pu', 'ぺ': 'pe', 'ぽ': 'po',
  'ゔ': 'vu',
};
const toHiragana = (ch: string) => {
  const c = ch.charCodeAt(0);
  return c >= 0x30A1 && c <= 0x30F6 ? String.fromCharCode(c - 0x60) : ch;
};

// Polyphonic surnames & common characters where standard reading differs from the ICU bucket's default tone-1 reading
const PINYIN_OVERRIDES: Record<string, string> = {
  '曾': 'zeng', '单': 'shan', '区': 'ou', '仇': 'qiu', '查': 'zha', '解': 'xie', '朴': 'piao', '阿': 'a', '乐': 'le',
  '沈': 'shen', '贾': 'jia', '盛': 'sheng', '任': 'ren', '石': 'shi', '长': 'zhang', '行': 'xing', '重': 'zhong',
  '朝': 'chao', '传': 'chuan', '万': 'wan', '华': 'hua', '陆': 'lu', '叶': 'ye', '都': 'du', '盖': 'ge', '秘': 'bi',
  '冼': 'xian', '繁': 'po', '隗': 'kui', '缪': 'miao', '折': 'she', '阚': 'kan', '尉': 'yu', '种': 'chong',
  '句': 'gou', '员': 'yun', '过': 'guo', '哈': 'ha', '能': 'nai', '宿': 'su', '相': 'xiang', '红': 'hong',
  '要': 'yao', '粘': 'nian', '祭': 'zhai', '度': 'du', '黑': 'hei', '率': 'lv', '那': 'na', '艾': 'ai', '车': 'che',
  '藏': 'zang', '齐': 'qi', '卜': 'bu', '戚': 'qi', '邹': 'zou', '郭': 'guo', '和': 'he', '佛': 'fo', '陈': 'chen', '张': 'zhang',
  '王': 'wang', '李': 'li', '刘': 'liu', '黄': 'huang', '赵': 'zhao', '周': 'zhou', '吴': 'wu', '徐': 'xu', '孙': 'sun',
  '胡': 'hu', '朱': 'zhu', '高': 'gao', '林': 'lin', '罗': 'luo', '郑': 'zheng', '梁': 'liang', '谢': 'xie', '宋': 'song',
  '唐': 'tang', '许': 'xu', '韩': 'han', '冯': 'feng', '邓': 'deng', '曹': 'cao', '彭': 'peng', '肖': 'xiao', '田': 'tian',
  '董': 'dong', '袁': 'yuan', '潘': 'pan', '于': 'yu', '蒋': 'jiang', '蔡': 'cai', '余': 'yu', '杜': 'du', '程': 'cheng',
  '苏': 'su', '魏': 'wei', '吕': 'lv', '丁': 'ding', '姚': 'yao', '卢': 'lu', '姜': 'jiang', '崔': 'cui', '钟': 'zhong',
  '谭': 'tan', '汪': 'wang', '范': 'fan', '金': 'jin', '廖': 'liao', '夏': 'xia', '韦': 'wei', '付': 'fu', '方': 'fang',
  '白': 'bai', '孟': 'meng', '熊': 'xiong', '秦': 'qin', '邱': 'qiu', '江': 'jiang', '尹': 'yin', '薛': 'xue', '闫': 'yan',
  '段': 'duan', '雷': 'lei', '侯': 'hou', '龙': 'long', '史': 'shi', '陶': 'tao', '黎': 'li', '贺': 'he', '顾': 'gu',
  '毛': 'mao', '郝': 'hao', '龚': 'gong', '邵': 'shao', '钱': 'qian', '严': 'yan', '覃': 'qin', '武': 'wu', '戴': 'dai',
  '莫': 'mo', '孔': 'kong', '向': 'xiang', '汤': 'tang', '馬': 'ma', '劉': 'liu', '楊': 'yang', '黃': 'huang', '趙': 'zhao',
  '吳': 'wu', '孫': 'sun', '鄭': 'zheng', '謝': 'xie', '許': 'xu', '韓': 'han', '馮': 'feng', '鄧': 'deng', '蕭': 'xiao',
  '葉': 'ye', '蘇': 'su', '盧': 'lu', '鍾': 'zhong', '陸': 'lu', '韋': 'wei', '嚴': 'yan', '張': 'zhang', '陳': 'chen',
};

// Every Mandarin Pinyin syllable paired with its minimum ICU zh-u-co-pinyin collation boundary character
const PINYIN_ANCHORS: [string, string][] = [
  ['a', '啊'], ['ai', '哎'], ['an', '安'], ['ang', '肮'], ['ao', '凹'], ['ba', '八'], ['bai', '掰'], ['ban', '扳'], ['bang', '帮'], ['bao', '包'],
  ['bei', '悲'], ['ben', '奔'], ['beng', '崩'], ['bi', '逼'], ['bian', '编'], ['biao', '标'], ['bie', '憋'], ['bin', '宾'], ['bing', '冰'], ['bo', '波'],
  ['bu', '逋'], ['ca', '擦'], ['cai', '猜'], ['can', '参'], ['cang', '仓'], ['cao', '操'], ['ce', '册'], ['cen', '岑'], ['ceng', '噌'], ['cha', '叉'],
  ['chai', '拆'], ['chan', '掺'], ['chang', '昌'], ['chao', '抄'], ['che', '车'], ['chen', '抻'], ['cheng', '撑'], ['chi', '吃'], ['chong', '充'], ['chou', '抽'],
  ['chu', '出'], ['chuai', '揣'], ['chuan', '川'], ['chuang', '窗'], ['chui', '吹'], ['chun', '春'], ['chuo', '戳'], ['ci', '呲'], ['cong', '聪'], ['cou', '凑'],
  ['cu', '粗'], ['cuan', '蹿'], ['cui', '催'], ['cun', '村'], ['cuo', '搓'], ['da', '搭'], ['dai', '呆'], ['dan', '丹'], ['dang', '当'], ['dao', '刀'],
  ['de', '嘚'], ['dei', '得'], ['deng', '登'], ['di', '低'], ['dia', '嗲'], ['dian', '颠'], ['diao', '刁'], ['die', '爹'], ['ding', '丁'], ['diu', '丢'],
  ['dong', '东'], ['dou', '兜'], ['du', '督'], ['duan', '端'], ['dui', '堆'], ['dun', '吨'], ['duo', '多'], ['e', '鹅'], ['ei', '诶'], ['en', '恩'],
  ['er', '儿'], ['fa', '发'], ['fan', '帆'], ['fang', '方'], ['fei', '飞'], ['fen', '分'], ['feng', '风'], ['fo', '坲'], ['fou', '缶'], ['fu', '夫'],
  ['ga', '旮'], ['gai', '该'], ['gan', '干'], ['gang', '刚'], ['gao', '高'], ['ge', '哥'], ['gei', '给'], ['gen', '根'], ['geng', '耕'], ['gong', '工'],
  ['gou', '勾'], ['gu', '姑'], ['gua', '瓜'], ['guai', '乖'], ['guan', '关'], ['guang', '光'], ['gui', '归'], ['gun', '衮'], ['guo', '呙'], ['ha', '哈'],
  ['hai', '嗨'], ['han', '酣'], ['hang', '夯'], ['hao', '蒿'], ['he', '喝'], ['hei', '黑'], ['hen', '痕'], ['heng', '哼'], ['hong', '轰'], ['hou', '侯'],
  ['hu', '乎'], ['hua', '花'], ['huai', '怀'], ['huan', '欢'], ['huang', '荒'], ['hui', '灰'], ['hun', '昏'], ['huo', '豁'], ['ji', '几'], ['jia', '加'],
  ['jian', '尖'], ['jiang', '江'], ['jiao', '交'], ['jie', '阶'], ['jin', '今'], ['jing', '京'], ['jiong', '迥'], ['jiu', '纠'], ['ju', '居'], ['juan', '捐'],
  ['jue', '撅'], ['jun', '军'], ['ka', '咖'], ['kai', '开'], ['kan', '刊'], ['kang', '康'], ['kao', '尻'], ['ke', '科'], ['ken', '肯'], ['keng', '坑'],
  ['kong', '空'], ['kou', '抠'], ['ku', '枯'], ['kua', '夸'], ['kuai', '快'], ['kuan', '宽'], ['kuang', '框'], ['kui', '亏'], ['kun', '昆'], ['kuo', '阔'],
  ['la', '拉'], ['lai', '来'], ['lan', '兰'], ['lang', '郎'], ['lao', '捞'], ['le', '勒'], ['lei', '雷'], ['leng', '冷'], ['li', '哩'], ['lia', '俩'],
  ['lian', '怜'], ['liang', '凉'], ['liao', '撩'], ['lie', '咧'], ['lin', '拎'], ['ling', '灵'], ['liu', '溜'], ['long', '龙'], ['lou', '搂'], ['lu', '噜'],
  ['lv', '驴'], ['luan', '孪'], ['lue', '略'], ['lun', '抡'], ['luo', '罗'], ['ma', '妈'], ['mai', '埋'], ['man', '蛮'], ['mang', '忙'], ['mao', '猫'],
  ['me', '么'], ['mei', '眉'], ['men', '门'], ['meng', '蒙'], ['mi', '咪'], ['mian', '眠'], ['miao', '喵'], ['mie', '咩'], ['min', '民'], ['ming', '名'],
  ['miu', '谬'], ['mo', '摸'], ['mou', '哞'], ['mu', '毪'], ['na', '拿'], ['nai', '乃'], ['nan', '南'], ['nang', '囊'], ['nao', '挠'], ['ne', '呢'],
  ['nei', '内'], ['nen', '嫩'], ['neng', '能'], ['ni', '妮'], ['nian', '拈'], ['niang', '娘'], ['niao', '鸟'], ['nie', '捏'], ['nin', '您'], ['ning', '宁'],
  ['niu', '牛'], ['nong', '农'], ['nou', '耨'], ['nu', '奴'], ['nv', '女'], ['nuan', '暖'], ['nue', '虐'], ['nuo', '挪'], ['o', '哦'], ['ou', '欧'],
  ['pa', '啪'], ['pai', '拍'], ['pan', '潘'], ['pang', '胖'], ['pao', '抛'], ['pei', '胚'], ['pen', '喷'], ['peng', '烹'], ['pi', '批'], ['pian', '偏'],
  ['piao', '飘'], ['pie', '撇'], ['pin', '拼'], ['ping', '平'], ['po', '坡'], ['pou', '剖'], ['pu', '扑'], ['qi', '七'], ['qia', '掐'], ['qian', '千'],
  ['qiang', '枪'], ['qiao', '敲'], ['qie', '切'], ['qin', '亲'], ['qing', '青'], ['qiong', '穷'], ['qiu', '丘'], ['qu', '区'], ['quan', '圈'], ['que', '缺'],
  ['qun', '群'], ['ran', '然'], ['rang', '嚷'], ['rao', '饶'], ['re', '热'], ['ren', '人'], ['reng', '扔'], ['ri', '日'], ['rong', '荣'], ['rou', '肉'],
  ['ru', '如'], ['ruan', '软'], ['rui', '瑞'], ['run', '润'], ['ruo', '若'], ['sa', '撒'], ['sai', '腮'], ['san', '三'], ['sang', '桑'], ['sao', '骚'],
  ['se', '色'], ['sen', '森'], ['seng', '僧'], ['sha', '杀'], ['shai', '筛'], ['shan', '山'], ['shang', '伤'], ['shao', '烧'], ['she', '奢'], ['shen', '申'],
  ['sheng', '生'], ['shi', '诗'], ['shou', '收'], ['shu', '书'], ['shua', '刷'], ['shuai', '衰'], ['shuan', '栓'], ['shuang', '双'], ['shui', '水'], ['shun', '顺'],
  ['shuo', '说'], ['si', '私'], ['song', '松'], ['sou', '搜'], ['su', '苏'], ['suan', '酸'], ['sui', '虽'], ['sun', '孙'], ['suo', '缩'], ['ta', '他'],
  ['tai', '胎'], ['tan', '摊'], ['tang', '汤'], ['tao', '涛'], ['te', '特'], ['teng', '腾'], ['ti', '梯'], ['tian', '天'], ['tiao', '挑'], ['tie', '贴'],
  ['ting', '听'], ['tong', '通'], ['tou', '偷'], ['tu', '突'], ['tuan', '湍'], ['tui', '推'], ['tun', '吞'], ['tuo', '拖'], ['wa', '挖'], ['wai', '歪'],
  ['wan', '弯'], ['wang', '汪'], ['wei', '威'], ['wen', '温'], ['weng', '翁'], ['wo', '窝'], ['wu', '乌'], ['xi', '西'], ['xia', '瞎'], ['xian', '先'],
  ['xiang', '香'], ['xiao', '肖'], ['xie', '些'], ['xin', '新'], ['xing', '星'], ['xiong', '胸'], ['xiu', '修'], ['xu', '需'], ['xuan', '宣'], ['xue', '薛'],
  ['xun', '寻'], ['ya', '丫'], ['yan', '烟'], ['yang', '央'], ['yao', '腰'], ['ye', '耶'], ['yi', '一'], ['yin', '因'], ['ying', '英'], ['yo', '哟'],
  ['yong', '拥'], ['you', '优'], ['yu', '迂'], ['yuan', '冤'], ['yue', '约'], ['yun', '云'], ['za', '匝'], ['zai', '灾'], ['zan', '咱'], ['zang', '脏'],
  ['zao', '遭'], ['ze', '则'], ['zei', '贼'], ['zen', '怎'], ['zeng', '增'], ['zha', '渣'], ['zhai', '摘'], ['zhan', '占'], ['zhang', '张'], ['zhao', '招'],
  ['zhe', '遮'], ['zhen', '真'], ['zheng', '正'], ['zhi', '知'], ['zhong', '中'], ['zhou', '周'], ['zhu', '朱'], ['zhua', '抓'], ['zhuai', '拽'], ['zhuan', '专'],
  ['zhuang', '庄'], ['zhui', '追'], ['zhun', '准'], ['zhuo', '桌'], ['zi', '资'], ['zong', '宗'], ['zou', '邹'], ['zu', '租'], ['zuan', '钻'], ['zui', '嘴'],
  ['zun', '尊'], ['zuo', '做'],
];

let pinyinCollator: Intl.Collator | null | undefined;
function hanToPinyin(ch: string): string | null {
  if (PINYIN_OVERRIDES[ch]) return PINYIN_OVERRIDES[ch];
  if (pinyinCollator === undefined) {
    try {
      const c = new Intl.Collator('zh-u-co-pinyin');
      pinyinCollator = c.compare('啊', '八') < 0 && c.compare('八', '张') < 0 ? c : null;
    } catch { pinyinCollator = null; }
  }
  if (!pinyinCollator) return null;
  if (pinyinCollator.compare(ch, PINYIN_ANCHORS[0][1]) < 0) return null;
  let lo = 0, hi = PINYIN_ANCHORS.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pinyinCollator.compare(PINYIN_ANCHORS[mid][1], ch) <= 0) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans >= 0 ? PINYIN_ANCHORS[ans][0] : null;
}

const isHan = (c: number) => (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) || (c >= 0xF900 && c <= 0xFAFF);
const isHangulSyllable = (c: number) => c >= 0xAC00 && c <= 0xD7A3;
const isKana = (c: number) => (c >= 0x3041 && c <= 0x3096) || (c >= 0x30A1 && c <= 0x30F6) || c === 0x30FC;
const isCyrillic = (c: number) => c >= 0x0400 && c <= 0x04FF;
const isGreek = (c: number) => (c >= 0x0370 && c <= 0x03FF) || (c >= 0x1F00 && c <= 0x1FFF);
const isArabic = (c: number) => (c >= 0x0600 && c <= 0x06FF) || (c >= 0x0750 && c <= 0x077F);
const isArabicDiacritic = (c: number) => (c >= 0x064B && c <= 0x065F) || c === 0x0670 || c === 0x0640;

const capFirst = (s: string, upper: boolean) => upper && s ? s[0].toUpperCase() + s.slice(1) : s;

/**
 * Deterministic rule-based transliteration to Latin letters for CJK/Pinyin, Hangul Revised Romanization,
 * Japanese Kana Hepburn, Cyrillic BGN/PCGN, Greek, and Arabic.
 * Rare or unsupported scripts (!hasLatin && unmappedRatio > 0.3) are marked testable: false.
 */
export function transliterateToLatin(name: string): TransliterationResult {
  const raw = String(name || '').trim().replace(/\s+/g, ' ');
  if (!raw) return { text: '', script: 'Unknown', transliterated: false, testable: false };
  // NFKC handles Arabic presentation forms cleanly; NFKD decomposes accented Latin/Cyrillic/Greek marks
  const chars = [...raw.normalize('NFKC')];
  let latinLetters = 0, nonLatinLetters = 0, unmappedLetters = 0;
  const counts: Record<string, number> = { Han: 0, Hangul: 0, Kana: 0, Cyrillic: 0, Greek: 0, Arabic: 0, Other: 0 };
  let out = '';
  let prevTag = '';

  const pushSyllable = (s: string, tag: string) => {
    if (prevTag && prevTag !== tag && !out.endsWith(' ')) out += ' ';
    else if ((tag === 'Han' || tag === 'Hangul') && prevTag === tag && !out.endsWith(' ')) out += ' ';
    out += s;
    prevTag = tag;
  };

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cp = ch.codePointAt(0)!;
    if (/\p{M}/u.test(ch) || isArabicDiacritic(cp)) continue;
    if (cp === 0x30FB || cp === 0x00B7 || ch === '、' || ch === '，' || ch === '。') {
      if (out && !out.endsWith(' ')) out += ' ';
      prevTag = '';
      continue;
    }
    if (/\p{Script=Latin}/u.test(ch)) {
      latinLetters++;
      if (prevTag && prevTag !== 'Latin' && !out.endsWith(' ')) out += ' ';
      out += ch;
      prevTag = 'Latin';
      continue;
    }
    if (!/\p{L}/u.test(ch)) {
      // digits, whitespace, punctuation
      if (/\s/.test(ch)) { if (out && !out.endsWith(' ')) out += ' '; prevTag = ''; }
      else { out += ch; prevTag = ''; }
      continue;
    }

    // Non-Latin letter
    nonLatinLetters++;
    if (isKana(cp)) {
      counts.Kana++;
      if (ch === 'ー') { prevTag = 'Kana'; continue; }
      const h = toHiragana(ch);
      if (h === 'っ') {
        const nextH = i + 1 < chars.length ? toHiragana(chars[i + 1]) : '';
        const nextSyl = KANA_MAP[nextH];
        if (nextSyl && /^[bcdfghjklmnpqrstvwxyz]/.test(nextSyl)) {
          const dbl = nextSyl.startsWith('ch') ? 't' : nextSyl[0];
          pushSyllable(dbl, 'Kana');
        }
        prevTag = 'Kana';
        continue;
      }
      if (i + 1 < chars.length) {
        const pair = h + toHiragana(chars[i + 1]);
        if (KANA_DIGRAPHS[pair]) {
          counts.Kana++; nonLatinLetters++;
          pushSyllable(KANA_DIGRAPHS[pair], 'Kana');
          i++;
          continue;
        }
      }
      if (KANA_MAP[h]) pushSyllable(KANA_MAP[h], 'Kana');
      else unmappedLetters++;
      continue;
    }
    if (isHangulSyllable(cp)) {
      counts.Hangul++;
      const s = cp - 0xAC00;
      const L = Math.floor(s / 588), V = Math.floor((s % 588) / 28), T = s % 28;
      pushSyllable(HANGUL_L[L] + HANGUL_V[V] + HANGUL_T[T], 'Hangul');
      continue;
    }
    if (HANGUL_JAMO[ch] !== undefined) {
      counts.Hangul++;
      pushSyllable(HANGUL_JAMO[ch], 'Hangul');
      continue;
    }
    if (isHan(cp)) {
      counts.Han++;
      const py = hanToPinyin(ch);
      if (py) pushSyllable(py, 'Han');
      else unmappedLetters++;
      continue;
    }
    if (isCyrillic(cp)) {
      counts.Cyrillic++;
      const decomposed = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      const base = decomposed.toLowerCase();
      const mapped = CYRILLIC_MAP[base] ?? CYRILLIC_MAP[ch.toLowerCase()];
      if (mapped !== undefined) {
        const isUpper = ch !== ch.toLowerCase() && ch === ch.toUpperCase();
        pushSyllable(capFirst(mapped, isUpper), 'Cyrillic');
      } else unmappedLetters++;
      continue;
    }
    if (isGreek(cp)) {
      counts.Greek++;
      const isUpper = ch !== ch.toLowerCase() && ch === ch.toUpperCase();
      const base = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      if (i + 1 < chars.length && isGreek(chars[i + 1].codePointAt(0)!)) {
        const nextBase = chars[i + 1].normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const dg = GREEK_DIGRAPHS.find(([k]) => k === base + nextBase);
        if (dg) {
          counts.Greek++; nonLatinLetters++;
          pushSyllable(capFirst(dg[1], isUpper), 'Greek');
          i++;
          continue;
        }
      }
      if (GREEK_MAP[base] !== undefined) pushSyllable(capFirst(GREEK_MAP[base], isUpper), 'Greek');
      else unmappedLetters++;
      continue;
    }
    if (isArabic(cp)) {
      counts.Arabic++;
      if (ch === 'ي' || ch === 'ى') {
        const nextIsArabic = i + 1 < chars.length && isArabic(chars[i + 1].codePointAt(0)!) && !isArabicDiacritic(chars[i + 1].codePointAt(0)!);
        pushSyllable(nextIsArabic ? 'y' : 'i', 'Arabic');
      } else if (ARABIC_MAP[ch] !== undefined) {
        pushSyllable(ARABIC_MAP[ch], 'Arabic');
      } else {
        unmappedLetters++;
      }
      continue;
    }
    counts.Other++;
    unmappedLetters++;
  }

  const text = out.replace(/\s+/g, ' ').trim();
  const totalLetters = latinLetters + nonLatinLetters;
  const hasLatin = latinLetters > 0;
  const unmappedRatio = totalLetters > 0 ? unmappedLetters / totalLetters : 1;
  const testable = totalLetters > 0 && !(!hasLatin && unmappedRatio > 0.3);

  let script = 'Latin';
  if (nonLatinLetters > 0) {
    // Prefer Kana when mixed Han+Kana (Japanese), else dominant non-Latin script
    if (counts.Kana > 0) script = 'Kana';
    else script = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Other';
  }
  const transliterated = nonLatinLetters > 0 && text.length > 0 && (latinLetters + nonLatinLetters - unmappedLetters) > 0 && text !== raw;
  return { text: transliterated || hasLatin ? text : '', script, transliterated, testable };
}

/**
 * Generates screening variants for a transliterated name so CJK/Hangul 3–4 syllable names match both
 * space-separated ("CHEN, Ming Hua") and joined given-name ("CHEN, Minghua") entries in OFAC/BIS.
 */
export function transliterationVariants(name: string): string[] {
  const tr = transliterateToLatin(name);
  if (!tr.testable || !tr.text) return [];
  const out = [tr.text];
  if (tr.transliterated && (tr.script === 'Han' || tr.script === 'Hangul')) {
    const parts = tr.text.split(' ').filter(Boolean);
    if (parts.length === 3) out.push(`${parts[0]} ${parts[1]}${parts[2]}`);
    else if (parts.length === 4) {
      out.push(`${parts[0]} ${parts[1]}${parts[2]}${parts[3]}`);
      out.push(`${parts[0]}${parts[1]} ${parts[2]}${parts[3]}`);
    }
  }
  return [...new Set(out)];
}

/**
 * Phonetic key for name tokens (Metaphone-style with transliteration equivalences such as
 * Mohamed/Muhammad, Zhang/Chang, Smith/Smyth, Yusuf/Iusuf) used alongside 2-char prefixes in indexList().
 */
export function phoneticKey(word: string): string {
  let w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return '';
  w = w
    .replace(/^zh/, 'C')
    .replace(/^kn|^gn|^pn|^ae|^wr/, (m) => m.slice(1))
    .replace(/^wh/, 'w')
    .replace(/^x/, 's')
    .replace(/ph/g, 'f')
    .replace(/kh/g, 'k')
    .replace(/sch|sh/g, 'S')
    .replace(/ch|zh/g, 'C')
    .replace(/th/g, 't')
    .replace(/qu/g, 'k')
    .replace(/ck/g, 'k')
    .replace(/gh(?=$|[^aeiou])/g, '')
    .replace(/gh/g, 'g')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/d|t/g, 'T')
    .replace(/v|w/g, 'V')
    .replace(/z/g, 's')
    .replace(/q/g, 'k')
    .replace(/x/g, 'KS');
  const first = w[0];
  let rest = w.slice(1).replace(/[aeiouy]/g, '');
  // Keep initial vowel/glide distinction collapsed for transliterated initials (A/E/I/O/U/Y -> A, except keep consonant)
  const head = /[aeiouy]/.test(first) ? 'A' : first.toUpperCase();
  const raw = (head + rest.toUpperCase()).replace(/(.)\1+/g, '$1');
  return raw.slice(0, 6);
}

/** The words of a name that identify it. Preserves short surname/given-name particles (e.g. "Le Van An", "Yi Du",
 *  "Van De La Co") whenever stripping them would leave fewer than two distinctive tokens. */
export function tokens(norm: string): string[] {
  const all = norm.split(' ').filter(Boolean);
  const strict = all.filter((w) => !NOISE.has(w));
  if (strict.length >= 2) return strict;
  const withParticles = all.filter((w) => !NOISE_DROP.has(w));
  if (withParticles.length >= 2 && !withParticles.every((w) => PARTICLES.has(w))) return withParticles;
  if (strict.length === 1 && strict[0].length >= 4 && withParticles.length === 1) return strict;
  if (all.length >= 2 && all.some((w) => !NOISE_DROP.has(w))) return all;
  return strict;
}

/** Jaro-Winkler similarity of two words, 0 to 1. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array(a.length).fill(false), bm = new Array(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (bm[j] || a[i] !== b[j]) continue;
      am[i] = bm[j] = true; m++; break;
    }
  }
  if (!m) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!am[i]) continue;
    while (!bm[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let p = 0;
  while (p < 4 && p < a.length && p < b.length && a[p] === b[p]) p++;
  return jaro + p * 0.1 * (1 - jaro);
}

/** Every word of a name scores at least this against its partner (spelling and transliteration differences only). */
export const WORD_MIN = 0.92;
/** ... and the words together at least this. */
export const NAME_MIN = 0.95;

/**
 * How closely two names match, 0 when they do not: word order does not matter, a missing middle name does not matter,
 * but every word of the shorter name (at least two) must have its own close partner in the longer one, the shorter name
 * must cover at least half of the longer one, and short words (three letters or fewer) must be equal. A one-word name
 * matches only a one-word name that is exactly the same.
 */
export function nameScore(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s.length === 1) return l.length === 1 && s[0] === l[0] && s[0].length >= 4 ? 1 : 0;
  // A name composed solely of noise/particle tokens (e.g. "De La" or "Van De La Co") must match token-for-token
  // without partial-subset matching, preventing "De La" from flooding matches against longer names.
  if (s.every((w) => NOISE.has(w)) && s.length !== l.length) return 0;
  if (s.length / l.length < 0.5) return 0;
  const used = new Set<number>();
  let sum = 0;
  for (const w of s) {
    let best = 0, at = -1;
    for (let j = 0; j < l.length; j++) {
      if (used.has(j)) continue;
      // short words must be equal; longer ones may differ by a letter or two (or share a phonetic transliteration key), not by a whole syllable (Smith, Smithson)
      let v = 0;
      if (w.length <= 3 || l[j].length <= 3) {
        v = w === l[j] ? 1 : 0;
      } else {
        const jw = jaroWinkler(w, l[j]);
        const ph = phoneticKey(w);
        const samePh = ph.length >= 3 && ph === phoneticKey(l[j]);
        if (samePh && jw >= 0.70) {
          v = Math.max(jw, 0.95);
        } else if (Math.abs(w.length - l[j].length) <= Math.max(1, Math.floor(Math.min(w.length, l[j].length) / 4))) {
          v = jw;
        }
      }
      if (v > best) { best = v; at = j; }
    }
    if (best < WORD_MIN) return 0;
    used.add(at); sum += best;
  }
  const score = sum / s.length;
  return score >= NAME_MIN ? score : 0;
}

/** A list ready to screen against: each name's words, indexed by 2-char prefixes and phonetic keys. */
export interface ListIndex { names: readonly ListedName[]; words: string[][]; byPrefix: Map<string, number[]>; byPhonetic?: Map<string, number[]> }
export function indexList(names: readonly ListedName[]): ListIndex {
  const words: string[][] = [], byPrefix = new Map<string, number[]>(), byPhonetic = new Map<string, number[]>();
  names.forEach((n, i) => {
    const w = tokens(n.norm); words.push(w);
    for (const p of new Set(w.map((x) => x.slice(0, 2)))) { let a = byPrefix.get(p); if (!a) byPrefix.set(p, (a = [])); a.push(i); }
    for (const ph of new Set(w.filter((x) => x.length >= 4).map(phoneticKey).filter(Boolean))) {
      let a = byPhonetic.get(ph); if (!a) byPhonetic.set(ph, (a = [])); a.push(i);
    }
  });
  return { names, words, byPrefix, byPhonetic };
}

/**
 * The listed names a creator's names match, each with whether a country matches too (then it is for review).
 * Candidate rows share either a 2-char word prefix or a phonetic key with the creator's name.
 */
export function screen(list: readonly ListedName[] | ListIndex, who: { names: string[]; countries: string[]; etype: EntryType }): Match[] {
  const ix = Array.isArray(list) ? indexList(list as readonly ListedName[]) : (list as ListIndex);
  const mine = [...new Set(who.names.map((n) => normalize(n)).filter(Boolean))].map((n) => ({ n, t: tokens(n) })).filter((x) => x.t.length);
  const cc = new Set(who.countries.map((c) => String(c || '').toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)));
  const best = new Map<string, Match>();
  for (const m of mine) {
    const seen = new Set<number>();
    const candidates: number[] = [];
    for (const p of new Set(m.t.map((x) => x.slice(0, 2)))) {
      for (const i of ix.byPrefix.get(p) || []) if (!seen.has(i)) { seen.add(i); candidates.push(i); }
    }
    if (ix.byPhonetic) {
      for (const ph of new Set(m.t.filter((x) => x.length >= 4).map(phoneticKey).filter(Boolean))) {
        for (const i of ix.byPhonetic.get(ph) || []) if (!seen.has(i)) { seen.add(i); candidates.push(i); }
      }
    }
    for (const i of candidates) {
      const e = ix.names[i];
      if (e.etype !== who.etype && e.etype !== 'any') continue;
      const score = nameScore(m.t, ix.words[i]);
      if (!score) continue;
      const countryMatch = e.countries.split(',').some((c) => c && cc.has(c));
      const hit: Match = { name: e, screened: m.n, score: Math.round(score * 1000) / 1000, countryMatch, level: countryMatch ? 'review' : 'logged' };
      const key = e.uid + '|' + e.norm, had = best.get(key);
      if (!had || (hit.level === 'review' && had.level !== 'review') || (hit.level === had.level && hit.score > had.score)) best.set(key, hit);
    }
  }
  return [...best.values()].sort((x, y) => (x.level === y.level ? y.score - x.score : x.level === 'review' ? -1 : 1));
}

// ---- countries --------------------------------------------------------------------------------------------------------

/** OFAC's spellings that are not the usual English region names. */
const COUNTRY_ALIASES: Record<string, string> = {
  'korea north': 'KP', 'north korea': 'KP', 'korea democratic peoples republic of': 'KP', 'korea south': 'KR', 'south korea': 'KR', 'korea republic of': 'KR',
  burma: 'MM', myanmar: 'MM', russia: 'RU', 'russian federation': 'RU', iran: 'IR', syria: 'SY', venezuela: 'VE', bolivia: 'BO', laos: 'LA', vietnam: 'VN',
  'congo democratic republic of the': 'CD', 'democratic republic of the congo': 'CD', 'congo republic of the': 'CG', 'republic of the congo': 'CG', congo: 'CG',
  'cote d ivoire': 'CI', 'cote divoire': 'CI', 'ivory coast': 'CI', turkey: 'TR', turkiye: 'TR', 'czech republic': 'CZ', macedonia: 'MK', 'north macedonia': 'MK',
  moldova: 'MD', tanzania: 'TZ', 'united kingdom': 'GB', uk: 'GB', 'great britain': 'GB', 'united states': 'US', usa: 'US', 'united states of america': 'US',
  'west bank': 'PS', gaza: 'PS', 'palestinian territories': 'PS', palestine: 'PS', crimea: 'UA', 'region crimea': 'UA', 'region kherson': 'UA', 'region zaporizhzhia': 'UA', 'region donetsk peoples republic': 'UA', 'region luhansk peoples republic': 'UA',
  'bosnia and herzegovina': 'BA', 'bosnia herzegovina': 'BA', 'netherlands antilles': 'CW', 'cabo verde': 'CV', 'cape verde': 'CV', 'brunei': 'BN', 'swaziland': 'SZ', 'eswatini': 'SZ',
  'hong kong': 'HK', macau: 'MO', macao: 'MO', taiwan: 'TW', 'the gambia': 'GM', gambia: 'GM', 'the bahamas': 'BS', bahamas: 'BS', 'saint kitts and nevis': 'KN', 'st kitts and nevis': 'KN',
  'saint vincent and the grenadines': 'VC', 'saint lucia': 'LC', 'sao tome and principe': 'ST', 'timor leste': 'TL', 'east timor': 'TL', 'micronesia federated states of': 'FM', 'kosovo': 'XK',
  'the netherlands': 'NL', 'holland': 'NL', 'uae': 'AE', 'united arab emirates': 'AE', 'vatican city': 'VA', 'holy see': 'VA', 'curacao': 'CW', 'sint maarten': 'SX', 'british virgin islands': 'VG', 'virgin islands british': 'VG',
};
let COUNTRIES: Map<string, string> | null = null;
function countryIndex(): Map<string, string> {
  if (COUNTRIES) return COUNTRIES;
  const m = new Map<string, string>();
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b), name = dn.of(code);
      if (!name || name === code || /unknown/i.test(name)) continue;
      m.set(normalize(name), code);
      // "Myanmar (Burma)", "Congo - Kinshasa": the part before the bracket or dash as well
      const head = normalize(name.split(/[(\-–]/)[0]);
      if (head && !m.has(head)) m.set(head, code);
    }
  } catch { /* no Intl region names: the aliases alone */ }
  for (const [k, v] of Object.entries(COUNTRY_ALIASES)) m.set(normalize(k), v);
  return (COUNTRIES = m);
}

/** The ISO 3166 code of a country named in OFAC's files, or null. */
export function countryCode(name: string): string | null {
  const n = normalize(name).replace(/^region /, '');
  if (!n) return null;
  const idx = countryIndex();
  return idx.get(n) ?? idx.get('region ' + n) ?? null;
}

const ALPHA3_TO_2: Record<string, string> = {
  AFG: 'AF', ALA: 'AX', ALB: 'AL', DZA: 'DZ', ASM: 'AS', AND: 'AD', AGO: 'AO', AIA: 'AI', ATA: 'AQ', ATG: 'AG',
  ARG: 'AR', ARM: 'AM', ABW: 'AW', AUS: 'AU', AUT: 'AT', AZE: 'AZ', BHS: 'BS', BHR: 'BH', BGD: 'BD', BRB: 'BB',
  BLR: 'BY', BEL: 'BE', BLZ: 'BZ', BEN: 'BJ', BMU: 'BM', BTN: 'BT', BOL: 'BO', BES: 'BQ', BIH: 'BA', BWA: 'BW',
  BVT: 'BV', BRA: 'BR', IOT: 'IO', BRN: 'BN', BGR: 'BG', BFA: 'BF', BDI: 'BI', CPV: 'CV', KHM: 'KH', CMR: 'CM',
  CAN: 'CA', CYM: 'KY', CAF: 'CF', TCD: 'TD', CHL: 'CL', CHN: 'CN', CXR: 'CX', CCK: 'CC', COL: 'CO', COM: 'KM',
  COG: 'CG', COD: 'CD', COK: 'CK', CRI: 'CR', CIV: 'CI', HRV: 'HR', CUB: 'CU', CUW: 'CW', CYP: 'CY', CZE: 'CZ',
  DNK: 'DK', DJI: 'DJ', DMA: 'DM', DOM: 'DO', ECU: 'EC', EGY: 'EG', SLV: 'SV', GNQ: 'GQ', ERI: 'ER', EST: 'EE',
  SWZ: 'SZ', ETH: 'ET', FLK: 'FK', FRO: 'FO', FJI: 'FJ', FIN: 'FI', FRA: 'FR', GUF: 'GF', PYF: 'PF', ATF: 'TF',
  GAB: 'GA', GMB: 'GM', GEO: 'GE', DEU: 'DE', GHA: 'GH', GIB: 'GI', GRC: 'GR', GRL: 'GL', GRD: 'GD', GLP: 'GP',
  GUM: 'GU', GTM: 'GT', GGY: 'GG', GIN: 'GN', GNB: 'GW', GUY: 'GY', HTI: 'HT', HMD: 'HM', VAT: 'VA', HND: 'HN',
  HKG: 'HK', HUN: 'HU', ISL: 'IS', IND: 'IN', IDN: 'ID', IRN: 'IR', IRQ: 'IQ', IRL: 'IE', IMN: 'IM', ISR: 'IL',
  ITA: 'IT', JAM: 'JM', JPN: 'JP', JEY: 'JE', JOR: 'JO', KAZ: 'KZ', KEN: 'KE', KIR: 'KI', PRK: 'KP', KOR: 'KR',
  KWT: 'KW', KGZ: 'KG', LAO: 'LA', LVA: 'LV', LBN: 'LB', LSO: 'LS', LBR: 'LR', LBY: 'LY', LIE: 'LI', LTU: 'LT',
  LUX: 'LU', MAC: 'MO', MDG: 'MG', MWI: 'MW', MYS: 'MY', MDV: 'MV', MLI: 'ML', MLT: 'MT', MHL: 'MH', MTQ: 'MQ',
  MRT: 'MR', MUS: 'MU', MYT: 'YT', MEX: 'MX', FSM: 'FM', MDA: 'MD', MCO: 'MC', MNG: 'MN', MNE: 'ME', MSR: 'MS',
  MAR: 'MA', MOZ: 'MZ', MMR: 'MM', NAM: 'NA', NRU: 'NR', NPL: 'NP', NLD: 'NL', NCL: 'NC', NZL: 'NZ', NIC: 'NI',
  NER: 'NE', NGA: 'NG', NIU: 'NU', NFK: 'NF', MKD: 'MK', MNP: 'MP', NOR: 'NO', OMN: 'OM', PAK: 'PK', PLW: 'PW',
  PSE: 'PS', PAN: 'PA', PNG: 'PG', PRY: 'PY', PER: 'PE', PHL: 'PH', PCN: 'PN', POL: 'PL', PRT: 'PT', PRI: 'PR',
  QAT: 'QA', REU: 'RE', ROU: 'RO', RUS: 'RU', RWA: 'RW', BLM: 'BL', SHN: 'SH', KNA: 'KN', LCA: 'LC', MAF: 'MF',
  SPM: 'PM', VCT: 'VC', WSM: 'WS', SMR: 'SM', STP: 'ST', SAU: 'SA', SEN: 'SN', SRB: 'RS', SYC: 'SC', SLE: 'SL',
  SGP: 'SG', SXM: 'SX', SVK: 'SK', SVN: 'SI', SLB: 'SB', SOM: 'SO', ZAF: 'ZA', SGS: 'GS', SSD: 'SS', ESP: 'ES',
  LKA: 'LK', SDN: 'SD', SUR: 'SR', SJM: 'SJ', SWE: 'SE', CHE: 'CH', SYR: 'SY', TWN: 'TW', TJK: 'TJ', TZA: 'TZ',
  THA: 'TH', TLS: 'TL', TGO: 'TG', TKL: 'TK', TON: 'TO', TTO: 'TT', TUN: 'TN', TUR: 'TR', TKM: 'TM', TCA: 'TC',
  TUV: 'TV', UGA: 'UG', UKR: 'UA', ARE: 'AE', GBR: 'GB', USA: 'US', UMI: 'UM', URY: 'UY', UZB: 'UZ', VUT: 'VU',
  VEN: 'VE', VNM: 'VN', VGB: 'VG', VIR: 'VI', WLF: 'WF', ESH: 'EH', YEM: 'YE', ZMB: 'ZM', ZWE: 'ZW', XKX: 'XK',
};

/** Converts an ISO alpha-2, ISO alpha-3 (e.g. from Didit issuing_state), or country name into an uppercase alpha-2 code. */
export function toAlpha2(v: string | null | undefined): string | null {
  const s = String(v || '').trim().toUpperCase();
  if (!s) return null;
  if (/^[A-Z]{2}$/.test(s)) return s;
  if (/^[A-Z]{3}$/.test(s)) return ALPHA3_TO_2[s] || null;
  return countryCode(s);
}

/** Countries an entry's remarks tie it to: nationality, citizenship, place of birth, registration. */
export function remarkCountries(remarks: string): string[] {
  const out = new Set<string>(), r = String(remarks || '');
  for (const m of r.matchAll(/(?:nationality(?: of registration)?|citizen|citizenship|country of registration|registration country|organization established date[^;]*?;\s*registered in)\s*:?\s*([^;.()]+)/gi)) {
    const c = countryCode(m[1]); if (c) out.add(c);
  }
  // POB Damascus, Syria; POB Tehran, Iran: the country is the last part of the place
  for (const m of r.matchAll(/\bPOB\s+([^;]+)/g)) {
    const parts = m[1].split(','), c = countryCode(parts[parts.length - 1]);
    if (c) out.add(c);
  }
  return [...out];
}

// ---- OFAC's files ------------------------------------------------------------------------------------------------------

/** An incremental CSV reader (RFC 4180 quoting): push text in pieces, get the finished rows back. Used for the large
 *  screening-list file so it is never held whole in memory. */
export class CsvReader {
  private row: string[] = []; private f = ''; private q = false; private quoteEnd = false; private cr = false;
  push(text: string): string[][] {
    const out: string[][] = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (this.cr) { this.cr = false; if (ch === '\n') continue; }
      if (this.q) {
        if (this.quoteEnd) { this.quoteEnd = false; if (ch === '"') { this.f += '"'; continue; } this.q = false; }
        else if (ch === '"') { this.quoteEnd = true; continue; }
        else { this.f += ch; continue; }
      }
      if (ch === '"') { this.q = true; this.quoteEnd = false; }
      else if (ch === ',') { this.row.push(this.f); this.f = ''; }
      else if (ch === '\n' || ch === '\r') { this.cr = ch === '\r'; this.end(out); }
      else if (ch !== '\u001a') this.f += ch;
    }
    return out;
  }
  finish(): string[][] { const out: string[][] = []; if (this.q && this.quoteEnd) { this.q = false; this.quoteEnd = false; } this.end(out); return out; }
  private end(out: string[][]) { this.row.push(this.f); this.f = ''; if (this.row.some((x) => x.trim())) out.push(this.row); this.row = []; }
}

/** OFAC's comma-separated files: quoted fields with commas inside, "-0-" for an empty value, no header. */
export function parseCsv(text: string): string[][] {
  const r = new CsvReader(), rows = [...r.push(String(text || '')), ...r.finish()];
  return rows.map((x) => x.map((v) => { const t = v.trim(); return t === '-0-' ? '' : t; }));
}

export interface ListFiles { prim: string; alt: string; add: string }

/** One list (SDN or consolidated) as listed names: individuals and entities; vessels and aircraft are left out. */
export function parseList(list: 'SDN' | 'CONS', f: ListFiles): { entries: number; names: ListedName[] } {
  const countries = new Map<string, Set<string>>();
  const add = (id: string, c: string | null) => { if (!c) return; let s = countries.get(id); if (!s) countries.set(id, (s = new Set())); s.add(c); };
  for (const r of parseCsv(f.add)) if (r[0]) add(r[0], countryCode(r[4] || ''));
  const prim = new Map<string, { name: string; etype: EntryType; programs: string }>();
  for (const r of parseCsv(f.prim)) {
    const id = r[0], name = r[1] || '', type = (r[2] || '').toLowerCase();
    if (!id || !/^\d+$/.test(id) || !name || type === 'vessel' || type === 'aircraft') continue;
    prim.set(id, { name, etype: type === 'individual' ? 'individual' : 'entity', programs: (r[3] || '').replace(/\]\s*\[/g, ', ').replace(/[[\]]/g, '').slice(0, 200) });
    for (const c of remarkCountries(r[11] || '')) add(id, c);
  }
  const names: ListedName[] = [];
  const push = (id: string, name: string) => {
    const p = prim.get(id); if (!p || !name) return;
    const norm = normalize(name); if (!tokens(norm).length) return;
    names.push({ uid: `${list}:${id}`, list, etype: p.etype, name: name.slice(0, 300), norm: norm.slice(0, 300), countries: [...(countries.get(id) || [])].sort().join(','), programs: p.programs, primary: p.name.slice(0, 300) });
  };
  for (const [id, p] of prim) push(id, p.name);
  for (const r of parseCsv(f.alt)) if (r[0]) push(r[0], r[3] || '');
  return { entries: prim.size, names };
}

// ---- the Consolidated Screening List (trade.gov) -------------------------------------------------------------------------

/** One entry from trade.gov's Consolidated Screening List file: OFAC's SDN and non-SDN lists (the same as OFAC's own
 *  files) and the Commerce Department's Entity List and Denied Persons List are kept; the other agencies' lists are not
 *  (owner's decision, 2026-12-13). */
export interface CslEntry { id: string; list: ListCode; etype: EntryType | 'any'; name: string; alt: string[]; countries: string[]; programs: string }

/** Values of a multi-valued CSL column ("a; b; c"). */
const many = (v: string | undefined) => String(v || '').split(/;\s*/).map((x) => x.trim()).filter(Boolean);
/** A country given as an ISO code or a name. */
const anyCountry = (v: string) => (/^[A-Z]{2}$/.test(v.trim()) ? v.trim() : countryCode(v));

/** Which kept list a CSL row's source names, or null for a list that is not screened. */
export function cslList(source: string): ListCode | null {
  if (/treasury/i.test(source)) return /specially designated nationals/i.test(source) ? 'SDN' : 'CONS';
  if (/\bentity list\b/i.test(source)) return 'EL';
  if (/denied persons/i.test(source)) return 'DPL';
  return null;
}

/** Reads CSL rows (the first is the header) and keeps the Treasury's sanctions entries (SDN and non-SDN lists) and the
 *  Commerce Department's Entity List and Denied Persons List. */
export class CslReader {
  private cols: Record<string, number> | null = null;
  readonly entries: CslEntry[] = [];
  rows(rows: string[][]): void {
    for (const r of rows) {
      if (!this.cols) { this.cols = Object.fromEntries(r.map((h, i) => [h.trim().toLowerCase(), i])); continue; }
      const get = (k: string) => { const i = this.cols![k]; return i == null ? '' : String(r[i] ?? '').trim(); };
      const list = cslList(get('source'));
      if (!list) continue;
      const type = get('type').toLowerCase(), name = get('name');
      if (!name || type === 'vessel' || type === 'aircraft') continue;
      const countries = new Set<string>();
      for (const a of many(get('addresses'))) { const parts = a.split(',').map((x) => x.trim()).filter(Boolean); const c = parts.length ? anyCountry(parts[parts.length - 1]) : null; if (c) countries.add(c); }
      for (const k of ['citizenships', 'nationalities']) for (const v of many(get(k))) { const c = anyCountry(v); if (c) countries.add(c); }
      for (const v of many(get('places_of_birth'))) { const parts = v.split(','); const c = anyCountry(parts[parts.length - 1]); if (c) countries.add(c); }
      for (const c of remarkCountries(get('remarks'))) countries.add(c);
      this.entries.push({ id: get('entity_number') || get('_id') || name, list, etype: type === 'individual' ? 'individual' : type === 'entity' || list === 'SDN' || list === 'CONS' ? 'entity' : 'any',
        name, alt: many(get('alt_names')), countries: [...countries].sort(), programs: many(get('programs')).join(', ').slice(0, 200) });
    }
  }
}

/** CSL entries as listed names, like parseList's. */
export function cslNames(entries: CslEntry[]): { sdn: number; cons: number; el: number; dpl: number; names: ListedName[] } {
  const names: ListedName[] = [];
  const n = { SDN: 0, CONS: 0, EL: 0, DPL: 0 };
  for (const e of entries) {
    n[e.list]++;
    for (const x of [e.name, ...e.alt]) {
      const norm = normalize(x); if (!tokens(norm).length) continue;
      names.push({ uid: `${e.list}:${e.id}`, list: e.list, etype: e.etype, name: x.slice(0, 300), norm: norm.slice(0, 300), countries: e.countries.join(','), programs: e.programs, primary: e.name.slice(0, 300) });
    }
  }
  return { sdn: n.SDN, cons: n.CONS, el: n.EL, dpl: n.DPL, names };
}

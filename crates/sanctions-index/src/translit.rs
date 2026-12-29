#[path = "pinyin_table.rs"]
mod pinyin_table;

use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use crate::normalize::{is_latin_letter, is_letter, is_mark};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TransliterationResult {
    pub text: String,
    pub script: &'static str,
    pub transliterated: bool,
    pub testable: bool,
}

#[inline]
fn is_han(c: u32) -> bool {
    (0x4E00..=0x9FFF).contains(&c)
        || (0x3400..=0x4DBF).contains(&c)
        || (0xF900..=0xFAFF).contains(&c)
}

#[inline]
fn is_hangul_syllable(c: u32) -> bool {
    (0xAC00..=0xD7A3).contains(&c)
}

#[inline]
fn is_kana(c: u32) -> bool {
    (0x3041..=0x3096).contains(&c) || (0x30A1..=0x30F6).contains(&c) || c == 0x30FC
}

#[inline]
fn is_cyrillic(c: u32) -> bool {
    (0x0400..=0x04FF).contains(&c)
}

#[inline]
fn is_greek(c: u32) -> bool {
    (0x0370..=0x03FF).contains(&c) || (0x1F00..=0x1FFF).contains(&c)
}

#[inline]
fn is_arabic(c: u32) -> bool {
    (0x0600..=0x06FF).contains(&c) || (0x0750..=0x077F).contains(&c)
}

#[inline]
fn is_arabic_diacritic(c: u32) -> bool {
    (0x064B..=0x065F).contains(&c) || c == 0x0670 || c == 0x0640
}

#[inline]
fn to_hiragana(ch: char) -> char {
    let c = ch as u32;
    if (0x30A1..=0x30F6).contains(&c) {
        char::from_u32(c - 0x60).unwrap_or(ch)
    } else {
        ch
    }
}

fn pinyin_override(ch: char) -> Option<&'static str> {
    Some(match ch {
        '曾' => "zeng", '单' => "shan", '区' => "ou", '仇' => "qiu", '查' => "zha",
        '解' => "xie", '朴' => "piao", '阿' => "a", '乐' => "le", '沈' => "shen",
        '贾' => "jia", '盛' => "sheng", '任' => "ren", '石' => "shi", '长' => "zhang",
        '行' => "xing", '重' => "zhong", '朝' => "chao", '传' => "chuan", '万' => "wan",
        '华' => "hua", '陆' => "lu", '叶' => "ye", '都' => "du", '盖' => "ge",
        '秘' => "bi", '冼' => "xian", '繁' => "po", '隗' => "kui", '缪' => "miao",
        '折' => "she", '阚' => "kan", '尉' => "yu", '种' => "chong", '句' => "gou",
        '员' => "yun", '过' => "guo", '哈' => "ha", '能' => "nai", '宿' => "su",
        '相' => "xiang", '红' => "hong", '要' => "yao", '粘' => "nian", '祭' => "zhai",
        '度' => "du", '黑' => "hei", '率' => "lv", '那' => "na", '艾' => "ai",
        '车' => "che", '藏' => "zang", '齐' => "qi", '卜' => "bu", '戚' => "qi",
        '邹' => "zou", '郭' => "guo", '和' => "he", '佛' => "fo", '陈' => "chen",
        '张' => "zhang", '王' => "wang", '李' => "li", '刘' => "liu", '黄' => "huang",
        '赵' => "zhao", '周' => "zhou", '吴' => "wu", '徐' => "xu", '孙' => "sun",
        '胡' => "hu", '朱' => "zhu", '高' => "gao", '林' => "lin", '罗' => "luo",
        '郑' => "zheng", '梁' => "liang", '谢' => "xie", '宋' => "song", '唐' => "tang",
        '许' => "xu", '韩' => "han", '冯' => "feng", '邓' => "deng", '曹' => "cao",
        '彭' => "peng", '肖' => "xiao", '田' => "tian", '董' => "dong", '袁' => "yuan",
        '潘' => "pan", '于' => "yu", '蒋' => "jiang", '蔡' => "cai", '余' => "yu",
        '杜' => "du", '程' => "cheng", '苏' => "su", '魏' => "wei", '吕' => "lv",
        '丁' => "ding", '姚' => "yao", '卢' => "lu", '姜' => "jiang", '崔' => "cui",
        '钟' => "zhong", '谭' => "tan", '汪' => "wang", '范' => "fan", '金' => "jin",
        '廖' => "liao", '夏' => "xia", '韦' => "wei", '付' => "fu", '方' => "fang",
        '白' => "bai", '孟' => "meng", '熊' => "xiong", '秦' => "qin", '邱' => "qiu",
        '江' => "jiang", '尹' => "yin", '薛' => "xue", '闫' => "yan", '段' => "duan",
        '雷' => "lei", '侯' => "hou", '龙' => "long", '史' => "shi", '陶' => "tao",
        '黎' => "li", '贺' => "he", '顾' => "gu", '毛' => "mao", '郝' => "hao",
        '龚' => "gong", '邵' => "shao", '钱' => "qian", '严' => "yan", '覃' => "qin",
        '武' => "wu", '戴' => "dai", '莫' => "mo", '孔' => "kong", '向' => "xiang",
        '汤' => "tang", '馬' => "ma", '劉' => "liu", '楊' => "yang", '黃' => "huang",
        '趙' => "zhao", '吳' => "wu", '孫' => "sun", '鄭' => "zheng", '謝' => "xie",
        '許' => "xu", '韓' => "han", '馮' => "feng", '鄧' => "deng", '蕭' => "xiao",
        '葉' => "ye", '蘇' => "su", '盧' => "lu", '鍾' => "zhong", '陸' => "lu",
        '韋' => "wei", '嚴' => "yan", '張' => "zhang", '陳' => "chen",
        _ => return None,
    })
}

pub fn han_to_pinyin(ch: char) -> Option<&'static str> {
    if let Some(ov) = pinyin_override(ch) {
        return Some(ov);
    }
    let cp = ch as u32;
    let idx: u16 = if (0x4E00..=0x9FFF).contains(&cp) {
        pinyin_table::PINYIN_CJK[(cp - 0x4E00) as usize]
    } else if (0x3400..=0x4DBF).contains(&cp) {
        let cp16 = cp as u16;
        let pos = pinyin_table::PINYIN_EXT_A_RUNS
            .partition_point(|&(end_cp, _)| end_cp < cp16);
        pinyin_table::PINYIN_EXT_A_RUNS
            .get(pos)
            .map(|&(_, v)| v)
            .unwrap_or(0xFFFF)
    } else if (0xF900..=0xFAFF).contains(&cp) {
        pinyin_table::PINYIN_COMPAT[(cp - 0xF900) as usize]
    } else {
        0xFFFF
    };
    if idx == 0xFFFF {
        None
    } else {
        pinyin_table::PINYIN_SYLLABLES.get(idx as usize).copied()
    }
}

fn cyrillic_map(ch: char) -> Option<&'static str> {
    Some(match ch {
        'а' => "a", 'б' => "b", 'в' => "v", 'г' => "g", 'д' => "d", 'е' => "e",
        'ё' => "yo", 'ж' => "zh", 'з' => "z", 'и' => "i", 'й' => "y", 'к' => "k",
        'л' => "l", 'м' => "m", 'н' => "n", 'о' => "o", 'п' => "p", 'р' => "r",
        'с' => "s", 'т' => "t", 'у' => "u", 'ф' => "f", 'х' => "kh", 'ц' => "ts",
        'ч' => "ch", 'ш' => "sh", 'щ' => "shch", 'ъ' => "", 'ы' => "y", 'ь' => "",
        'э' => "e", 'ю' => "yu", 'я' => "ya",
        'є' => "ye", 'і' => "i", 'ї' => "yi", 'ґ' => "g", 'ў' => "w", 'ђ' => "dj",
        'ј' => "j", 'љ' => "lj", 'њ' => "nj", 'ћ' => "c", 'џ' => "dz", 'ѕ' => "dz",
        'ѓ' => "gj", 'ќ' => "kj",
        _ => return None,
    })
}

fn greek_digraph(a: char, b: char) -> Option<&'static str> {
    Some(match (a, b) {
        ('ο', 'υ') => "ou", ('α', 'υ') => "av", ('ε', 'υ') => "ev", ('η', 'υ') => "iv",
        ('α', 'ι') => "ai", ('ε', 'ι') => "ei", ('ο', 'ι') => "oi", ('υ', 'ι') => "yi",
        ('μ', 'π') => "b", ('ν', 'τ') => "d", ('γ', 'κ') => "g", ('γ', 'γ') => "ng",
        ('τ', 'σ') => "ts", ('τ', 'ζ') => "tz",
        _ => return None,
    })
}

fn greek_map(ch: char) -> Option<&'static str> {
    Some(match ch {
        'α' => "a", 'β' => "v", 'γ' => "g", 'δ' => "d", 'ε' => "e", 'ζ' => "z",
        'η' => "i", 'θ' => "th", 'ι' => "i", 'κ' => "k", 'λ' => "l", 'μ' => "m",
        'ν' => "n", 'ξ' => "x", 'ο' => "o", 'π' => "p", 'ρ' => "r", 'σ' => "s",
        'ς' => "s", 'τ' => "t", 'υ' => "y", 'φ' => "f", 'χ' => "ch", 'ψ' => "ps",
        'ω' => "o",
        _ => return None,
    })
}

fn arabic_map(ch: char) -> Option<&'static str> {
    Some(match ch {
        'ا' | 'أ' | 'آ' | 'ٱ' => "a", 'إ' => "i", 'ب' => "b", 'ت' => "t", 'ث' => "th",
        'ج' => "j", 'ح' => "h", 'خ' => "kh", 'د' => "d", 'ذ' => "dh", 'ر' => "r",
        'ز' => "z", 'س' => "s", 'ش' => "sh", 'ص' => "s", 'ض' => "d", 'ط' => "t",
        'ظ' => "z", 'ع' => "a", 'غ' => "gh", 'ف' => "f", 'ق' => "q", 'ك' | 'ک' => "k",
        'ل' => "l", 'م' => "m", 'ن' => "n", 'ه' => "h", 'ة' => "a", 'و' => "w",
        'ؤ' => "u", 'ي' | 'ی' | 'ئ' => "y", 'ى' => "a", 'ء' => "",
        'پ' => "p", 'چ' => "ch", 'ژ' => "zh", 'گ' => "g", 'ڤ' => "v",
        _ => return None,
    })
}

const HANGUL_L: [&str; 19] = [
    "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t",
    "p", "h",
];
const HANGUL_V: [&str; 21] = [
    "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we",
    "wi", "yu", "eu", "ui", "i",
];
const HANGUL_T: [&str; 28] = [
    "", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l", "l", "l", "l", "m", "p", "p",
    "t", "t", "ng", "t", "t", "k", "t", "p", "t",
];

fn hangul_jamo(ch: char) -> Option<&'static str> {
    Some(match ch {
        'ㄱ' => "g", 'ㄲ' => "kk", 'ㄴ' => "n", 'ㄷ' => "d", 'ㄸ' => "tt", 'ㄹ' => "r",
        'ㅁ' => "m", 'ㅂ' => "b", 'ㅃ' => "pp", 'ㅅ' => "s", 'ㅆ' => "ss", 'ㅇ' => "",
        'ㅈ' => "j", 'ㅉ' => "jj", 'ㅊ' => "ch", 'ㅋ' => "k", 'ㅌ' => "t", 'ㅍ' => "p",
        'ㅎ' => "h",
        'ㅏ' => "a", 'ㅐ' => "ae", 'ㅑ' => "ya", 'ㅒ' => "yae", 'ㅓ' => "eo", 'ㅔ' => "e",
        'ㅕ' => "yeo", 'ㅖ' => "ye", 'ㅗ' => "o", 'ㅘ' => "wa", 'ㅙ' => "wae", 'ㅚ' => "oe",
        'ㅛ' => "yo", 'ㅜ' => "u", 'ㅝ' => "wo", 'ㅞ' => "we", 'ㅟ' => "wi", 'ㅠ' => "yu",
        'ㅡ' => "eu", 'ㅢ' => "ui", 'ㅣ' => "i",
        _ => return None,
    })
}

fn kana_digraph(a: char, b: char) -> Option<&'static str> {
    Some(match (a, b) {
        ('き', 'ゃ') => "kya", ('き', 'ゅ') => "kyu", ('き', 'ょ') => "kyo",
        ('し', 'ゃ') => "sha", ('し', 'ゅ') => "shu", ('し', 'ょ') => "sho",
        ('ち', 'ゃ') => "cha", ('ち', 'ゅ') => "chu", ('ち', 'ょ') => "cho",
        ('に', 'ゃ') => "nya", ('に', 'ゅ') => "nyu", ('に', 'ょ') => "nyo",
        ('ひ', 'ゃ') => "hya", ('ひ', 'ゅ') => "hyu", ('ひ', 'ょ') => "hyo",
        ('み', 'ゃ') => "mya", ('み', 'ゅ') => "myu", ('み', 'ょ') => "myo",
        ('り', 'ゃ') => "rya", ('り', 'ゅ') => "ryu", ('り', 'ょ') => "ryo",
        ('ぎ', 'ゃ') => "gya", ('ぎ', 'ゅ') => "gyu", ('ぎ', 'ょ') => "gyo",
        ('じ', 'ゃ') => "ja", ('じ', 'ゅ') => "ju", ('じ', 'ょ') => "jo",
        ('ぢ', 'ゃ') => "ja", ('ぢ', 'ゅ') => "ju", ('ぢ', 'ょ') => "jo",
        ('び', 'ゃ') => "bya", ('び', 'ゅ') => "byu", ('び', 'ょ') => "byo",
        ('ぴ', 'ゃ') => "pya", ('ぴ', 'ゅ') => "pyu", ('ぴ', 'ょ') => "pyo",
        ('ふ', 'ぁ') => "fa", ('ふ', 'ぃ') => "fi", ('ふ', 'ぇ') => "fe", ('ふ', 'ぉ') => "fo",
        ('て', 'ぃ') => "ti", ('で', 'ぃ') => "di",
        ('う', 'ぃ') => "wi", ('う', 'ぇ') => "we", ('う', 'ぉ') => "wo",
        ('ゔ', 'ぁ') => "va", ('ゔ', 'ぃ') => "vi", ('ゔ', 'ぇ') => "ve", ('ゔ', 'ぉ') => "vo",
        ('し', 'ぇ') => "she", ('じ', 'ぇ') => "je", ('ち', 'ぇ') => "che",
        ('つ', 'ぁ') => "tsa", ('つ', 'ぃ') => "tsi", ('つ', 'ぇ') => "tse", ('つ', 'ぉ') => "tso",
        ('と', 'ぅ') => "tu", ('ど', 'ぅ') => "du",
        _ => return None,
    })
}

fn kana_map(ch: char) -> Option<&'static str> {
    Some(match ch {
        'あ' | 'ぁ' => "a", 'い' | 'ぃ' => "i", 'う' | 'ぅ' => "u", 'え' | 'ぇ' => "e", 'お' | 'ぉ' => "o",
        'か' => "ka", 'き' => "ki", 'く' => "ku", 'け' => "ke", 'こ' => "ko",
        'さ' => "sa", 'し' => "shi", 'す' => "su", 'せ' => "se", 'そ' => "so",
        'た' => "ta", 'ち' => "chi", 'つ' => "tsu", 'て' => "te", 'と' => "to",
        'な' => "na", 'に' => "ni", 'ぬ' => "nu", 'ね' => "ne", 'の' => "no",
        'は' => "ha", 'ひ' => "hi", 'ふ' => "fu", 'へ' => "he", 'ほ' => "ho",
        'ま' => "ma", 'み' => "mi", 'む' => "mu", 'め' => "me", 'も' => "mo",
        'や' | 'ゃ' => "ya", 'ゆ' | 'ゅ' => "yu", 'よ' | 'ょ' => "yo",
        'ら' => "ra", 'り' => "ri", 'る' => "ru", 'れ' => "re", 'ろ' => "ro",
        'わ' => "wa", 'ゐ' => "wi", 'ゑ' => "we", 'を' => "wo", 'ん' => "n",
        'が' => "ga", 'ぎ' => "gi", 'ぐ' => "gu", 'げ' => "ge", 'ご' => "go",
        'ざ' => "za", 'じ' => "ji", 'ず' => "zu", 'ぜ' => "ze", 'ぞ' => "zo",
        'だ' => "da", 'ぢ' => "ji", 'づ' => "zu", 'で' => "de", 'ど' => "do",
        'ば' => "ba", 'び' => "bi", 'ぶ' => "bu", 'べ' => "be", 'ぼ' => "bo",
        'ぱ' => "pa", 'ぴ' => "pi", 'ぷ' => "pu", 'ぺ' => "pe", 'ぽ' => "po",
        'ゔ' => "vu",
        _ => return None,
    })
}

fn push_cap_first(out: &mut String, s: &str, upper: bool) {
    if !upper || s.is_empty() {
        out.push_str(s);
        return;
    }
    let mut chars = s.chars();
    if let Some(first) = chars.next() {
        for uc in first.to_uppercase() {
            out.push(uc);
        }
        out.push_str(chars.as_str());
    }
}

fn nfkd_strip_0300_lower(ch: char) -> char {
    let mut base = ch;
    for d in ch.nfkd() {
        let cp = d as u32;
        if (0x0300..=0x036F).contains(&cp) {
            continue;
        }
        base = d;
        break;
    }
    base.to_lowercase().next().unwrap_or(base)
}

#[inline]
fn is_upper_case_char(ch: char) -> bool {
    let lower: String = ch.to_lowercase().collect();
    let upper: String = ch.to_uppercase().collect();
    let mut s = [0u8; 4];
    let cs: &str = ch.encode_utf8(&mut s);
    lower.as_str() != cs && upper.as_str() == cs
}

pub fn transliterate_to_latin(name: &str) -> TransliterationResult {
    // raw = String(name || '').trim().replace(/\s+/g, ' ')
    let mut raw = String::new();
    for word in name.split_whitespace() {
        if !raw.is_empty() {
            raw.push(' ');
        }
        raw.push_str(word);
    }
    if raw.is_empty() {
        return TransliterationResult {
            text: String::new(),
            script: "Unknown",
            transliterated: false,
            testable: false,
        };
    }

    let chars: Vec<char> = raw.nfkc().collect();
    let mut latin_letters = 0usize;
    let mut non_latin_letters = 0usize;
    let mut unmapped_letters = 0usize;
    // Order: Han, Hangul, Kana, Cyrillic, Greek, Arabic, Other
    let mut counts = [0usize; 7];
    let mut out = String::with_capacity(raw.len() * 2);
    let mut prev_tag: &str = "";

    let push_syl = |out: &mut String, prev_tag: &mut &str, s: &str, tag: &'static str, upper: bool| {
        if !prev_tag.is_empty() && *prev_tag != tag && !out.ends_with(' ') {
            out.push(' ');
        } else if (tag == "Han" || tag == "Hangul") && *prev_tag == tag && !out.ends_with(' ') {
            out.push(' ');
        }
        push_cap_first(out, s, upper);
        *prev_tag = tag;
    };

    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        let cp = ch as u32;
        if is_mark(ch) || is_arabic_diacritic(cp) {
            i += 1;
            continue;
        }
        if cp == 0x30FB || cp == 0x00B7 || ch == '、' || ch == '，' || ch == '。' {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            prev_tag = "";
            i += 1;
            continue;
        }
        if is_latin_letter(ch) {
            latin_letters += 1;
            if !prev_tag.is_empty() && prev_tag != "Latin" && !out.ends_with(' ') {
                out.push(' ');
            }
            out.push(ch);
            prev_tag = "Latin";
            i += 1;
            continue;
        }
        if !is_letter(ch) {
            if ch.is_whitespace() {
                if !out.is_empty() && !out.ends_with(' ') {
                    out.push(' ');
                }
                prev_tag = "";
            } else {
                out.push(ch);
                prev_tag = "";
            }
            i += 1;
            continue;
        }

        non_latin_letters += 1;
        if is_kana(cp) {
            counts[2] += 1;
            if ch == 'ー' {
                prev_tag = "Kana";
                i += 1;
                continue;
            }
            let h = to_hiragana(ch);
            if h == 'っ' {
                if i + 1 < chars.len() {
                    let next_h = to_hiragana(chars[i + 1]);
                    if let Some(next_syl) = kana_map(next_h) {
                        if let Some(first_b) = next_syl.as_bytes().first() {
                            if matches!(
                                first_b,
                                b'b' | b'c' | b'd' | b'f' | b'g' | b'h' | b'j' | b'k' | b'l'
                                    | b'm' | b'n' | b'p' | b'q' | b'r' | b's' | b't' | b'v'
                                    | b'w' | b'x' | b'y' | b'z'
                            ) {
                                let dbl = if next_syl.starts_with("ch") {
                                    "t"
                                } else {
                                    &next_syl[..1]
                                };
                                push_syl(&mut out, &mut prev_tag, dbl, "Kana", false);
                            }
                        }
                    }
                }
                prev_tag = "Kana";
                i += 1;
                continue;
            }
            if i + 1 < chars.len() {
                let h2 = to_hiragana(chars[i + 1]);
                if let Some(dg) = kana_digraph(h, h2) {
                    counts[2] += 1;
                    non_latin_letters += 1;
                    push_syl(&mut out, &mut prev_tag, dg, "Kana", false);
                    i += 2;
                    continue;
                }
            }
            if let Some(syl) = kana_map(h) {
                push_syl(&mut out, &mut prev_tag, syl, "Kana", false);
            } else {
                unmapped_letters += 1;
            }
            i += 1;
            continue;
        }
        if is_hangul_syllable(cp) {
            counts[1] += 1;
            let s = (cp - 0xAC00) as usize;
            let l = s / 588;
            let v = (s % 588) / 28;
            let t = s % 28;
            let mut buf = String::with_capacity(8);
            buf.push_str(HANGUL_L[l]);
            buf.push_str(HANGUL_V[v]);
            buf.push_str(HANGUL_T[t]);
            push_syl(&mut out, &mut prev_tag, &buf, "Hangul", false);
            i += 1;
            continue;
        }
        if let Some(jamo) = hangul_jamo(ch) {
            counts[1] += 1;
            push_syl(&mut out, &mut prev_tag, jamo, "Hangul", false);
            i += 1;
            continue;
        }
        if is_han(cp) {
            counts[0] += 1;
            if let Some(py) = han_to_pinyin(ch) {
                push_syl(&mut out, &mut prev_tag, py, "Han", false);
            } else {
                unmapped_letters += 1;
            }
            i += 1;
            continue;
        }
        if is_cyrillic(cp) {
            counts[3] += 1;
            let base = nfkd_strip_0300_lower(ch);
            let mapped = cyrillic_map(base)
                .or_else(|| ch.to_lowercase().next().and_then(cyrillic_map));
            if let Some(m) = mapped {
                let upper = is_upper_case_char(ch);
                push_syl(&mut out, &mut prev_tag, m, "Cyrillic", upper);
            } else {
                unmapped_letters += 1;
            }
            i += 1;
            continue;
        }
        if is_greek(cp) {
            counts[4] += 1;
            let upper = is_upper_case_char(ch);
            let base = nfkd_strip_0300_lower(ch);
            if i + 1 < chars.len() && is_greek(chars[i + 1] as u32) {
                let next_base = nfkd_strip_0300_lower(chars[i + 1]);
                if let Some(dg) = greek_digraph(base, next_base) {
                    counts[4] += 1;
                    non_latin_letters += 1;
                    push_syl(&mut out, &mut prev_tag, dg, "Greek", upper);
                    i += 2;
                    continue;
                }
            }
            if let Some(m) = greek_map(base) {
                push_syl(&mut out, &mut prev_tag, m, "Greek", upper);
            } else {
                unmapped_letters += 1;
            }
            i += 1;
            continue;
        }
        if is_arabic(cp) {
            counts[5] += 1;
            if ch == 'ي' || ch == 'ى' {
                let next_is_arabic = i + 1 < chars.len()
                    && is_arabic(chars[i + 1] as u32)
                    && !is_arabic_diacritic(chars[i + 1] as u32);
                push_syl(
                    &mut out,
                    &mut prev_tag,
                    if next_is_arabic { "y" } else { "i" },
                    "Arabic",
                    false,
                );
            } else if let Some(m) = arabic_map(ch) {
                push_syl(&mut out, &mut prev_tag, m, "Arabic", false);
            } else {
                unmapped_letters += 1;
            }
            i += 1;
            continue;
        }

        counts[6] += 1;
        unmapped_letters += 1;
        i += 1;
    }

    let mut text = String::with_capacity(out.len());
    for word in out.split_whitespace() {
        if !text.is_empty() {
            text.push(' ');
        }
        text.push_str(word);
    }

    let total_letters = latin_letters + non_latin_letters;
    let has_latin = latin_letters > 0;
    let unmapped_ratio = if total_letters > 0 {
        (unmapped_letters as f64) / (total_letters as f64)
    } else {
        1.0
    };
    let testable = total_letters > 0 && !(!has_latin && unmapped_ratio > 0.3);

    let mut script = "Latin";
    if non_latin_letters > 0 {
        if counts[2] > 0 {
            script = "Kana";
        } else {
            const NAMES: [&str; 7] = ["Han", "Hangul", "Kana", "Cyrillic", "Greek", "Arabic", "Other"];
            let mut best_idx = 0usize;
            for idx in 1..7 {
                if counts[idx] > counts[best_idx] {
                    best_idx = idx;
                }
            }
            script = NAMES[best_idx];
        }
    }

    let transliterated = non_latin_letters > 0
        && !text.is_empty()
        && (latin_letters + non_latin_letters - unmapped_letters) > 0
        && text != raw;

    TransliterationResult {
        text: if transliterated || has_latin {
            text
        } else {
            String::new()
        },
        script,
        transliterated,
        testable,
    }
}

pub fn transliteration_variants(name: &str) -> Vec<String> {
    let tr = transliterate_to_latin(name);
    if !tr.testable || tr.text.is_empty() {
        return Vec::new();
    }
    let mut out = vec![tr.text.clone()];
    if tr.transliterated && (tr.script == "Han" || tr.script == "Hangul") {
        let parts: Vec<&str> = tr.text.split(' ').filter(|s| !s.is_empty()).collect();
        if parts.len() == 3 {
            let v = format!("{} {}{}", parts[0], parts[1], parts[2]);
            if !out.contains(&v) {
                out.push(v);
            }
        } else if parts.len() == 4 {
            let v1 = format!("{} {}{}{}", parts[0], parts[1], parts[2], parts[3]);
            if !out.contains(&v1) {
                out.push(v1);
            }
            let v2 = format!("{}{} {}{}", parts[0], parts[1], parts[2], parts[3]);
            if !out.contains(&v2) {
                out.push(v2);
            }
        }
    }
    out
}

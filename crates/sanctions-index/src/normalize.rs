#[path = "unicode_tables.rs"]
mod unicode_tables;
#[path = "country_table.rs"]
mod country_table;

use unicode_normalization::UnicodeNormalization;

pub const WORD_MIN: f64 = 0.92;
pub const NAME_MIN: f64 = 0.95;

#[inline]
fn in_ranges(cp: u32, ranges: &[(u32, u32)]) -> bool {
    ranges
        .binary_search_by(|&(lo, hi)| {
            if cp < lo {
                std::cmp::Ordering::Greater
            } else if cp > hi {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

#[inline]
pub fn is_mark(ch: char) -> bool {
    let cp = ch as u32;
    if cp < 0x0300 {
        return false;
    }
    in_ranges(cp, unicode_tables::MARK_RANGES)
}

#[inline]
pub fn is_letter(ch: char) -> bool {
    if ch.is_ascii() {
        return ch.is_ascii_alphabetic();
    }
    in_ranges(ch as u32, unicode_tables::LETTER_RANGES)
}

#[inline]
pub fn is_latin_letter(ch: char) -> bool {
    if ch.is_ascii() {
        return ch.is_ascii_alphabetic();
    }
    in_ranges(ch as u32, unicode_tables::LATIN_RANGES)
}

#[inline]
pub fn latin_fold(ch: char) -> Option<&'static str> {
    match ch {
        'ß' | 'ẞ' => Some("ss"),
        'æ' | 'Æ' => Some("ae"),
        'œ' | 'Œ' => Some("oe"),
        'ø' | 'Ø' | 'ɵ' | 'Ɵ' | 'ɔ' | 'Ɔ' => Some("o"),
        'ł' | 'Ł' => Some("l"),
        'đ' | 'Đ' | 'ð' | 'Ð' | 'ɗ' | 'Ɗ' | 'ɖ' | 'Ɖ' => Some("d"),
        'ı' | 'İ' | 'ɨ' | 'Ɨ' => Some("i"),
        'ə' | 'Ə' | 'ⱥ' | 'Ⱥ' => Some("a"),
        'þ' | 'Þ' => Some("th"),
        'ħ' | 'Ħ' => Some("h"),
        'ŋ' | 'Ŋ' => Some("ng"),
        'ŧ' | 'Ŧ' | 'ʈ' | 'Ʈ' | 'ⱦ' | 'Ⱦ' => Some("t"),
        'ĸ' | 'ƙ' | 'Ƙ' => Some("k"),
        'ƒ' | 'Ƒ' => Some("f"),
        'ƣ' | 'Ƣ' => Some("gh"),
        'ƶ' | 'Ƶ' => Some("z"),
        'ɓ' | 'Ɓ' => Some("b"),
        'ƴ' | 'Ƴ' | 'ɏ' | 'Ɏ' => Some("y"),
        'ɛ' | 'Ɛ' | 'ɇ' | 'Ɇ' => Some("e"),
        'ʋ' | 'Ʋ' => Some("v"),
        'ɣ' | 'Ɣ' => Some("g"),
        'ɲ' | 'Ɲ' => Some("n"),
        'ɽ' | 'Ɽ' => Some("r"),
        'ɍ' | 'Ɍ' => Some("r"),
        'ȼ' | 'Ȼ' => Some("c"),
        'ʉ' | 'Ʉ' => Some("u"),
        'ɂ' | 'Ɂ' => Some(""),
        _ => None,
    }
}

/// Lowercase ASCII words: NFKD, combining marks dropped, extended Latin folded to ASCII,
/// `&` -> ` and `, apostrophes stripped, non-`[a-z0-9]` -> single space, trimmed.
pub fn normalize_into(s: &str, out: &mut String) {
    out.clear();
    if s.is_empty() {
        return;
    }
    let mut pending_space = false;
    let push_space = |out: &mut String, pending: &mut bool| {
        if !out.is_empty() {
            *pending = true;
        }
    };
    let push_ascii = |out: &mut String, pending: &mut bool, b: u8| {
        if *pending {
            out.push(' ');
            *pending = false;
        }
        out.push(b as char);
    };
    let push_str = |out: &mut String, pending: &mut bool, seg: &str| {
        for &b in seg.as_bytes() {
            let lb = b.to_ascii_lowercase();
            if lb.is_ascii_lowercase() || lb.is_ascii_digit() {
                push_ascii(out, pending, lb);
            }
        }
    };

    for ch in s.nfkd() {
        if is_mark(ch) {
            continue;
        }
        if let Some(folded) = latin_fold(ch) {
            push_str(out, &mut pending_space, folded);
            continue;
        }
        if ch == '&' {
            push_space(out, &mut pending_space);
            push_str(out, &mut pending_space, "and");
            push_space(out, &mut pending_space);
            continue;
        }
        if ch == '\'' || ch == '\u{2019}' || ch == '`' {
            continue;
        }
        if ch.is_ascii() {
            let lb = (ch as u8).to_ascii_lowercase();
            if lb.is_ascii_lowercase() || lb.is_ascii_digit() {
                push_ascii(out, &mut pending_space, lb);
            } else {
                push_space(out, &mut pending_space);
            }
        } else {
            // Non-ASCII character not in LATIN_FOLD: check if any lowercase char is ASCII [a-z0-9]
            // (already handled for Kelvin sign U+212A via NFKD -> 'K'). Any other non-ASCII becomes space.
            let mut any_ascii_alnum = false;
            for lc in ch.to_lowercase() {
                if lc.is_ascii_lowercase() || lc.is_ascii_digit() {
                    push_ascii(out, &mut pending_space, lc as u8);
                    any_ascii_alnum = true;
                }
            }
            if !any_ascii_alnum {
                push_space(out, &mut pending_space);
            }
        }
    }
}

pub fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    normalize_into(s, &mut out);
    out
}

/// True when a string contains any letter outside the Latin script (after NFKD decomposition).
pub fn has_non_latin(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return false;
    }
    for ch in t.nfkd() {
        if is_letter(ch) && !is_latin_letter(ch) {
            return true;
        }
    }
    false
}

#[inline]
pub fn is_noise_drop(w: &str) -> bool {
    matches!(
        w,
        "mr" | "mrs" | "ms" | "miss" | "dr" | "prof" | "sir" | "sheikh" | "shaikh" | "haji"
            | "hajji" | "and" | "the" | "of" | "ltd" | "limited" | "llc" | "inc"
            | "incorporated" | "corp" | "corporation" | "co" | "company" | "plc" | "gmbh"
            | "ag" | "sa" | "sarl" | "srl" | "bv" | "nv" | "oy" | "ab" | "as" | "jsc"
            | "ojsc" | "pjsc" | "cjsc" | "ooo" | "oao" | "zao" | "pao" | "llp" | "lp"
            | "fze" | "fzco" | "fzc" | "pte" | "pty" | "sdn" | "bhd" | "kg" | "group"
            | "holding" | "holdings"
    )
}

#[inline]
pub fn is_particle(w: &str) -> bool {
    matches!(
        w,
        "al" | "el" | "bin" | "ibn" | "bint" | "ben" | "abu" | "abd" | "de" | "del" | "della"
            | "der" | "den" | "van" | "von" | "da" | "di" | "du" | "dos" | "das" | "la"
            | "le" | "y"
    )
}

#[inline]
pub fn is_noise(w: &str) -> bool {
    is_noise_drop(w) || is_particle(w)
}

/// Extract identifying tokens from an already-normalized string, reusing caller buffers.
pub fn tokens_into<'a>(
    norm: &'a str,
    out: &mut Vec<&'a str>,
    all: &mut Vec<&'a str>,
    with_particles: &mut Vec<&'a str>,
) {
    out.clear();
    all.clear();
    with_particles.clear();

    for w in norm.split(' ').filter(|s| !s.is_empty()) {
        all.push(w);
        if !is_noise_drop(w) {
            with_particles.push(w);
            if !is_particle(w) {
                out.push(w);
            }
        }
    }

    if out.len() >= 2 {
        return;
    }
    if with_particles.len() >= 2 && !with_particles.iter().all(|w| is_particle(w)) {
        out.clear();
        out.extend_from_slice(with_particles);
        return;
    }
    if out.len() == 1 && out[0].len() >= 4 && with_particles.len() == 1 {
        return;
    }
    if all.len() >= 2 && all.iter().any(|w| !is_noise_drop(w)) {
        out.clear();
        out.extend_from_slice(all);
    }
}

pub fn tokens(norm: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut all = Vec::new();
    let mut with_p = Vec::new();
    tokens_into(norm, &mut out, &mut all, &mut with_p);
    out
}

/// Stack-friendly phonetic key matching `phoneticKey` in `sanctions-core.ts`.
/// Returns `(buf, len)` where `len <= 6`.
pub fn phonetic_key_bytes(word: &str) -> ([u8; 6], usize) {
    let mut a = [0u8; 128];
    let mut alen = 0usize;
    let mut overflow: Option<Vec<u8>> = None;

    for &b in word.as_bytes() {
        let lb = b.to_ascii_lowercase();
        if lb.is_ascii_lowercase() {
            if let Some(ref mut v) = overflow {
                v.push(lb);
            } else if alen < a.len() {
                a[alen] = lb;
                alen += 1;
            } else {
                let mut v = Vec::with_capacity(256);
                v.extend_from_slice(&a[..alen]);
                v.push(lb);
                overflow = Some(v);
            }
        }
    }
    let slice: &[u8] = match overflow {
        Some(ref v) => v.as_slice(),
        None => &a[..alen],
    };
    if slice.is_empty() {
        return ([0; 6], 0);
    }

    // Apply leading-anchor rules, then global sequential rules into a small working buffer.
    let mut w1 = [0u8; 256];
    let mut w2 = [0u8; 256];
    let mut w1_vec: Vec<u8> = Vec::new();
    let mut w2_vec: Vec<u8> = Vec::new();
    let use_heap = slice.len() > 120;

    let mut cur_len = 0usize;
    {
        let dst = if use_heap {
            w1_vec.clear();
            w1_vec.resize(slice.len() * 2 + 4, 0);
            w1_vec.as_mut_slice()
        } else {
            &mut w1
        };

        // ^zh -> C; ^kn|^gn|^pn|^ae|^wr -> drop first; ^wh -> w; ^x -> s
        let mut i = 0;
        if slice.starts_with(b"zh") {
            dst[0] = b'C';
            cur_len = 1;
            i = 2;
        } else if slice.starts_with(b"kn")
            || slice.starts_with(b"gn")
            || slice.starts_with(b"pn")
            || slice.starts_with(b"ae")
            || slice.starts_with(b"wr")
        {
            i = 1;
        } else if slice.starts_with(b"wh") {
            dst[0] = b'w';
            cur_len = 1;
            i = 2;
        } else if slice.starts_with(b"x") {
            dst[0] = b's';
            cur_len = 1;
            i = 1;
        }
        let rem = slice.len() - i;
        dst[cur_len..cur_len + rem].copy_from_slice(&slice[i..]);
        cur_len += rem;
    }

    // Helper macro-like closures for byte-to-byte global replacements on (src -> dst)
    let replace_2_to_1 = |src: &[u8], dst: &mut [u8], pat: &[u8; 2], rep: u8| -> usize {
        let mut i = 0;
        let mut o = 0;
        while i < src.len() {
            if i + 1 < src.len() && src[i] == pat[0] && src[i + 1] == pat[1] {
                dst[o] = rep;
                o += 1;
                i += 2;
            } else {
                dst[o] = src[i];
                o += 1;
                i += 1;
            }
        }
        o
    };

    if use_heap {
        w2_vec.resize(slice.len() * 2 + 8, 0);
    }

    macro_rules! step {
        ($src_is_w1:expr, $body:expr) => {{
            let (src, dst): (&[u8], &mut [u8]) = if use_heap {
                if $src_is_w1 {
                    (&w1_vec[..cur_len], &mut w2_vec[..])
                } else {
                    (&w2_vec[..cur_len], &mut w1_vec[..])
                }
            } else if $src_is_w1 {
                (&w1[..cur_len], &mut w2[..])
            } else {
                (&w2[..cur_len], &mut w1[..])
            };
            cur_len = $body(src, dst);
        }};
    }

    // 1. ph -> f
    step!(true, |s: &[u8], d: &mut [u8]| replace_2_to_1(s, d, b"ph", b'f'));
    // 2. kh -> k
    step!(false, |s: &[u8], d: &mut [u8]| replace_2_to_1(s, d, b"kh", b'k'));
    // 3. sch|sh -> S
    step!(true, |s: &[u8], d: &mut [u8]| {
        let mut i = 0;
        let mut o = 0;
        while i < s.len() {
            if i + 2 < s.len() && &s[i..i + 3] == b"sch" {
                d[o] = b'S';
                o += 1;
                i += 3;
            } else if i + 1 < s.len() && &s[i..i + 2] == b"sh" {
                d[o] = b'S';
                o += 1;
                i += 2;
            } else {
                d[o] = s[i];
                o += 1;
                i += 1;
            }
        }
        o
    });
    // 4. ch|zh -> C
    step!(false, |s: &[u8], d: &mut [u8]| {
        let mut i = 0;
        let mut o = 0;
        while i < s.len() {
            if i + 1 < s.len() && (&s[i..i + 2] == b"ch" || &s[i..i + 2] == b"zh") {
                d[o] = b'C';
                o += 1;
                i += 2;
            } else {
                d[o] = s[i];
                o += 1;
                i += 1;
            }
        }
        o
    });
    // 5. th -> t
    step!(true, |s: &[u8], d: &mut [u8]| replace_2_to_1(s, d, b"th", b't'));
    // 6. qu -> k
    step!(false, |s: &[u8], d: &mut [u8]| replace_2_to_1(s, d, b"qu", b'k'));
    // 7. ck -> k
    step!(true, |s: &[u8], d: &mut [u8]| replace_2_to_1(s, d, b"ck", b'k'));
    // 8. gh(?=$|[^aeiou]) -> ''
    step!(false, |s: &[u8], d: &mut [u8]| {
        let mut i = 0;
        let mut o = 0;
        while i < s.len() {
            if i + 1 < s.len()
                && s[i] == b'g'
                && s[i + 1] == b'h'
                && (i + 2 == s.len()
                    || !matches!(s[i + 2], b'a' | b'e' | b'i' | b'o' | b'u'))
            {
                i += 2;
            } else {
                d[o] = s[i];
                o += 1;
                i += 1;
            }
        }
        o
    });
    // 9. gh -> g
    step!(true, |s: &[u8], d: &mut [u8]| replace_2_to_1(s, d, b"gh", b'g'));
    // 10-16 single-byte & x->KS in-place on w2 -> w1
    step!(false, |s: &[u8], d: &mut [u8]| {
        let mut o = 0;
        for i in 0..s.len() {
            let b = s[i];
            match b {
                b'c' => {
                    if i + 1 < s.len() && matches!(s[i + 1], b'e' | b'i' | b'y') {
                        d[o] = b's';
                    } else {
                        d[o] = b'k';
                    }
                    o += 1;
                }
                b'd' | b't' => {
                    d[o] = b'T';
                    o += 1;
                }
                b'v' | b'w' => {
                    d[o] = b'V';
                    o += 1;
                }
                b'z' => {
                    d[o] = b's';
                    o += 1;
                }
                b'q' => {
                    d[o] = b'k';
                    o += 1;
                }
                b'x' => {
                    d[o] = b'K';
                    d[o + 1] = b'S';
                    o += 2;
                }
                _ => {
                    d[o] = b;
                    o += 1;
                }
            }
        }
        o
    });

    let final_src: &[u8] = if use_heap {
        &w1_vec[..cur_len]
    } else {
        &w1[..cur_len]
    };
    if final_src.is_empty() {
        return ([0; 6], 0);
    }

    let first = final_src[0];
    let head = if matches!(first, b'a' | b'e' | b'i' | b'o' | b'u' | b'y') {
        b'A'
    } else {
        first.to_ascii_uppercase()
    };

    let mut out = [0u8; 6];
    out[0] = head;
    let mut out_len = 1usize;
    let mut prev = head;

    for &b in &final_src[1..] {
        if matches!(b, b'a' | b'e' | b'i' | b'o' | b'u' | b'y') {
            continue;
        }
        let up = b.to_ascii_uppercase();
        if up != prev {
            if out_len < 6 {
                out[out_len] = up;
                out_len += 1;
                if out_len == 6 {
                    break;
                }
            }
            prev = up;
        }
    }

    (out, out_len)
}

pub fn phonetic_key(word: &str) -> String {
    let (buf, len) = phonetic_key_bytes(word);
    std::str::from_utf8(&buf[..len]).unwrap_or("").to_string()
}

/// Jaro-Winkler similarity of two normalized ASCII words, 0.0 to 1.0.
pub fn jaro_winkler(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let al = ab.len();
    let bl = bb.len();
    if al == 0 || bl == 0 {
        return 0.0;
    }

    let range = (al.max(bl) / 2).saturating_sub(1);
    let mut am_stack = [false; 128];
    let mut bm_stack = [false; 128];
    let mut am_heap = Vec::new();
    let mut bm_heap = Vec::new();
    let (am, bm): (&mut [bool], &mut [bool]) = if al <= 128 && bl <= 128 {
        (&mut am_stack[..al], &mut bm_stack[..bl])
    } else {
        am_heap.resize(al, false);
        bm_heap.resize(bl, false);
        (&mut am_heap, &mut bm_heap)
    };

    let mut m = 0usize;
    for i in 0..al {
        let lo = i.saturating_sub(range);
        let hi = (i + range + 1).min(bl);
        for j in lo..hi {
            if bm[j] || ab[i] != bb[j] {
                continue;
            }
            am[i] = true;
            bm[j] = true;
            m += 1;
            break;
        }
    }
    if m == 0 {
        return 0.0;
    }

    let mut t = 0usize;
    let mut k = 0usize;
    for i in 0..al {
        if !am[i] {
            continue;
        }
        while !bm[k] {
            k += 1;
        }
        if ab[i] != bb[k] {
            t += 1;
        }
        k += 1;
    }

    let mf = m as f64;
    let jaro = (mf / (al as f64) + mf / (bl as f64) + (mf - (t as f64) / 2.0) / mf) / 3.0;
    let mut p = 0usize;
    let p_max = 4.min(al).min(bl);
    while p < p_max && ab[p] == bb[p] {
        p += 1;
    }
    jaro + (p as f64) * 0.1 * (1.0 - jaro)
}

#[derive(Clone, Copy)]
pub struct TokenWithPh<'a> {
    pub word: &'a str,
    pub ph: [u8; 6],
    pub ph_len: u8,
}

impl<'a> TokenWithPh<'a> {
    #[inline]
    pub fn from_word(word: &'a str) -> Self {
        let (ph, len) = if word.len() > 3 {
            phonetic_key_bytes(word)
        } else {
            ([0; 6], 0)
        };
        Self {
            word,
            ph,
            ph_len: len as u8,
        }
    }
}

pub fn name_score_pre(a: &[TokenWithPh<'_>], b: &[TokenWithPh<'_>]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (s, l) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if s.len() == 1 {
        return if l.len() == 1 && s[0].word == l[0].word && s[0].word.len() >= 4 {
            1.0
        } else {
            0.0
        };
    }
    if s.iter().all(|t| is_noise(t.word)) && s.len() != l.len() {
        return 0.0;
    }
    if (s.len() as f64) / (l.len() as f64) < 0.5 {
        return 0.0;
    }

    let mut used_stack = [false; 64];
    let mut used_heap = Vec::new();
    let used: &mut [bool] = if l.len() <= 64 {
        &mut used_stack[..l.len()]
    } else {
        used_heap.resize(l.len(), false);
        &mut used_heap
    };

    let mut sum = 0.0f64;
    for w in s {
        let mut best = 0.0f64;
        let mut at: Option<usize> = None;
        for (j, lj) in l.iter().enumerate() {
            if used[j] {
                continue;
            }
            let mut v = 0.0f64;
            if w.word.len() <= 3 || lj.word.len() <= 3 {
                if w.word == lj.word {
                    v = 1.0;
                }
            } else {
                let jw = jaro_winkler(w.word, lj.word);
                let same_ph = w.ph_len >= 3
                    && w.ph_len == lj.ph_len
                    && w.ph[..w.ph_len as usize] == lj.ph[..lj.ph_len as usize];
                if same_ph && jw >= 0.70 {
                    v = jw.max(0.95);
                } else {
                    let min_len = w.word.len().min(lj.word.len());
                    let max_diff = 1.max(min_len / 4);
                    if w.word.len().abs_diff(lj.word.len()) <= max_diff {
                        v = jw;
                    }
                }
            }
            if v > best {
                best = v;
                at = Some(j);
            }
        }
        if best < WORD_MIN {
            return 0.0;
        }
        if let Some(idx) = at {
            used[idx] = true;
        }
        sum += best;
    }
    let score = sum / (s.len() as f64);
    if score >= NAME_MIN {
        score
    } else {
        0.0
    }
}

pub fn name_score(a: &[&str], b: &[&str]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    // Fast stack allocation for typical token counts
    let mut aw_buf: Vec<TokenWithPh<'_>> = Vec::with_capacity(a.len());
    for &w in a {
        aw_buf.push(TokenWithPh::from_word(w));
    }
    let mut bw_buf: Vec<TokenWithPh<'_>> = Vec::with_capacity(b.len());
    for &w in b {
        bw_buf.push(TokenWithPh::from_word(w));
    }
    name_score_pre(&aw_buf, &bw_buf)
}

#[inline]
fn lookup_country(norm_key: &str) -> Option<&'static str> {
    country_table::COUNTRY_NAMES
        .binary_search_by(|&(k, _)| k.cmp(norm_key))
        .ok()
        .map(|i| country_table::COUNTRY_NAMES[i].1)
}

/// ISO 3166-1 alpha-2 code of a country named in OFAC/CSL files, or None.
pub fn country_code(name: &str) -> Option<&'static str> {
    let mut norm = normalize(name);
    if norm.starts_with("region ") {
        norm.drain(..7);
    }
    if norm.is_empty() {
        return None;
    }
    if let Some(c) = lookup_country(&norm) {
        return Some(c);
    }
    let mut prefixed = String::with_capacity(7 + norm.len());
    prefixed.push_str("region ");
    prefixed.push_str(&norm);
    lookup_country(&prefixed)
}

/// Converts an ISO alpha-2, ISO alpha-3, or country name into an uppercase alpha-2 code.
pub fn to_alpha2(v: &str) -> Option<String> {
    let s = v.trim().to_ascii_uppercase();
    if s.is_empty() {
        return None;
    }
    let b = s.as_bytes();
    if b.len() == 2 && b[0].is_ascii_uppercase() && b[1].is_ascii_uppercase() {
        return Some(s);
    }
    if b.len() == 3 && b.iter().all(|c| c.is_ascii_uppercase()) {
        return alpha3_to_2(&s).map(|x| x.to_string());
    }
    country_code(&s).map(|x| x.to_string())
}

pub fn alpha3_to_2(code: &str) -> Option<&'static str> {
    Some(match code {
        "AFG" => "AF", "ALA" => "AX", "ALB" => "AL", "DZA" => "DZ", "ASM" => "AS", "AND" => "AD",
        "AGO" => "AO", "AIA" => "AI", "ATA" => "AQ", "ATG" => "AG", "ARG" => "AR", "ARM" => "AM",
        "ABW" => "AW", "AUS" => "AU", "AUT" => "AT", "AZE" => "AZ", "BHS" => "BS", "BHR" => "BH",
        "BGD" => "BD", "BRB" => "BB", "BLR" => "BY", "BEL" => "BE", "BLZ" => "BZ", "BEN" => "BJ",
        "BMU" => "BM", "BTN" => "BT", "BOL" => "BO", "BES" => "BQ", "BIH" => "BA", "BWA" => "BW",
        "BVT" => "BV", "BRA" => "BR", "IOT" => "IO", "BRN" => "BN", "BGR" => "BG", "BFA" => "BF",
        "BDI" => "BI", "CPV" => "CV", "KHM" => "KH", "CMR" => "CM", "CAN" => "CA", "CYM" => "KY",
        "CAF" => "CF", "TCD" => "TD", "CHL" => "CL", "CHN" => "CN", "CXR" => "CX", "CCK" => "CC",
        "COL" => "CO", "COM" => "KM", "COG" => "CG", "COD" => "CD", "COK" => "CK", "CRI" => "CR",
        "CIV" => "CI", "HRV" => "HR", "CUB" => "CU", "CUW" => "CW", "CYP" => "CY", "CZE" => "CZ",
        "DNK" => "DK", "DJI" => "DJ", "DMA" => "DM", "DOM" => "DO", "ECU" => "EC", "EGY" => "EG",
        "SLV" => "SV", "GNQ" => "GQ", "ERI" => "ER", "EST" => "EE", "SWZ" => "SZ", "ETH" => "ET",
        "FLK" => "FK", "FRO" => "FO", "FJI" => "FJ", "FIN" => "FI", "FRA" => "FR", "GUF" => "GF",
        "PYF" => "PF", "ATF" => "TF", "GAB" => "GA", "GMB" => "GM", "GEO" => "GE", "DEU" => "DE",
        "GHA" => "GH", "GIB" => "GI", "GRC" => "GR", "GRL" => "GL", "GRD" => "GD", "GLP" => "GP",
        "GUM" => "GU", "GTM" => "GT", "GGY" => "GG", "GIN" => "GN", "GNB" => "GW", "GUY" => "GY",
        "HTI" => "HT", "HMD" => "HM", "VAT" => "VA", "HND" => "HN", "HKG" => "HK", "HUN" => "HU",
        "ISL" => "IS", "IND" => "IN", "IDN" => "ID", "IRN" => "IR", "IRQ" => "IQ", "IRL" => "IE",
        "IMN" => "IM", "ISR" => "IL", "ITA" => "IT", "JAM" => "JM", "JPN" => "JP", "JEY" => "JE",
        "JOR" => "JO", "KAZ" => "KZ", "KEN" => "KE", "KIR" => "KI", "PRK" => "KP", "KOR" => "KR",
        "KWT" => "KW", "KGZ" => "KG", "LAO" => "LA", "LVA" => "LV", "LBN" => "LB", "LSO" => "LS",
        "LBR" => "LR", "LBY" => "LY", "LIE" => "LI", "LTU" => "LT", "LUX" => "LU", "MAC" => "MO",
        "MDG" => "MG", "MWI" => "MW", "MYS" => "MY", "MDV" => "MV", "MLI" => "ML", "MLT" => "MT",
        "MHL" => "MH", "MTQ" => "MQ", "MRT" => "MR", "MUS" => "MU", "MYT" => "YT", "MEX" => "MX",
        "FSM" => "FM", "MDA" => "MD", "MCO" => "MC", "MNG" => "MN", "MNE" => "ME", "MSR" => "MS",
        "MAR" => "MA", "MOZ" => "MZ", "MMR" => "MM", "NAM" => "NA", "NRU" => "NR", "NPL" => "NP",
        "NLD" => "NL", "NCL" => "NC", "NZL" => "NZ", "NIC" => "NI", "NER" => "NE", "NGA" => "NG",
        "NIU" => "NU", "NFK" => "NF", "MKD" => "MK", "MNP" => "MP", "NOR" => "NO", "OMN" => "OM",
        "PAK" => "PK", "PLW" => "PW", "PSE" => "PS", "PAN" => "PA", "PNG" => "PG", "PRY" => "PY",
        "PER" => "PE", "PHL" => "PH", "PCN" => "PN", "POL" => "PL", "PRT" => "PT", "PRI" => "PR",
        "QAT" => "QA", "REU" => "RE", "ROU" => "RO", "RUS" => "RU", "RWA" => "RW", "BLM" => "BL",
        "SHN" => "SH", "KNA" => "KN", "LCA" => "LC", "MAF" => "MF", "SPM" => "PM", "VCT" => "VC",
        "WSM" => "WS", "SMR" => "SM", "STP" => "ST", "SAU" => "SA", "SEN" => "SN", "SRB" => "RS",
        "SYC" => "SC", "SLE" => "SL", "SGP" => "SG", "SXM" => "SX", "SVK" => "SK", "SVN" => "SI",
        "SLB" => "SB", "SOM" => "SO", "ZAF" => "ZA", "SGS" => "GS", "SSD" => "SS", "ESP" => "ES",
        "LKA" => "LK", "SDN" => "SD", "SUR" => "SR", "SJM" => "SJ", "SWE" => "SE", "CHE" => "CH",
        "SYR" => "SY", "TWN" => "TW", "TJK" => "TJ", "TZA" => "TZ", "THA" => "TH", "TLS" => "TL",
        "TGO" => "TG", "TKL" => "TK", "TON" => "TO", "TTO" => "TT", "TUN" => "TN", "TUR" => "TR",
        "TKM" => "TM", "TCA" => "TC", "TUV" => "TV", "UGA" => "UG", "UKR" => "UA", "ARE" => "AE",
        "GBR" => "GB", "USA" => "US", "UMI" => "UM", "URY" => "UY", "UZB" => "UZ", "VUT" => "VU",
        "VEN" => "VE", "VNM" => "VN", "VGB" => "VG", "VIR" => "VI", "WLF" => "WF", "ESH" => "EH",
        "YEM" => "YE", "ZMB" => "ZM", "ZWE" => "ZW", "XKX" => "XK",
        _ => return None,
    })
}

#[inline]
fn starts_with_ignore_ascii_case(hay: &str, needle: &str) -> bool {
    let hb = hay.as_bytes();
    let nb = needle.as_bytes();
    hb.len() >= nb.len() && hb[..nb.len()].eq_ignore_ascii_case(nb)
}

#[inline]
fn skip_ws_opt_colon_ws(s: &str, mut pos: usize) -> usize {
    let bytes = s.as_bytes();
    while pos < bytes.len() {
        let ch = s[pos..].chars().next().unwrap();
        if ch.is_whitespace() {
            pos += ch.len_utf8();
        } else {
            break;
        }
    }
    if pos < bytes.len() && bytes[pos] == b':' {
        pos += 1;
        while pos < bytes.len() {
            let ch = s[pos..].chars().next().unwrap();
            if ch.is_whitespace() {
                pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }
    pos
}

/// Countries an entry's remarks tie it to: nationality, citizenship, place of birth, registration.
pub fn remark_countries(remarks: &str) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    let mut push_unique = |c: &'static str| {
        if !out.contains(&c) {
            out.push(c);
        }
    };

    if remarks.is_empty() {
        return out;
    }

    // 1. /(?:nationality(?: of registration)?|citizen|citizenship|country of registration|registration country|organization established date[^;]*?;\s*registered in)\s*:?\s*([^;.()]+)/gi
    let mut pos = 0usize;
    while pos < remarks.len() {
        let tail = &remarks[pos..];
        let matched_kw_len: Option<usize> = if starts_with_ignore_ascii_case(tail, "nationality of registration") {
            Some("nationality of registration".len())
        } else if starts_with_ignore_ascii_case(tail, "nationality") {
            Some("nationality".len())
        } else if starts_with_ignore_ascii_case(tail, "citizenship") {
            // Try `citizen` first like JS regex; if `\s*:?\s*[^;.()]+` fails on `citizen` (because next is 's'), fallback to `citizenship`
            let after_cit = skip_ws_opt_colon_ws(remarks, pos + "citizen".len());
            // Since 's' is neither ws nor ':', `citizen` wouldn't match `citizenship...` unless followed by ws or ':'
            if after_cit == pos + "citizen".len() {
                Some("citizenship".len())
            } else {
                Some("citizen".len())
            }
        } else if starts_with_ignore_ascii_case(tail, "citizen") {
            Some("citizen".len())
        } else if starts_with_ignore_ascii_case(tail, "country of registration") {
            Some("country of registration".len())
        } else if starts_with_ignore_ascii_case(tail, "registration country") {
            Some("registration country".len())
        } else if starts_with_ignore_ascii_case(tail, "organization established date") {
            let start_scan = pos + "organization established date".len();
            let mut found = None;
            let mut scan = start_scan;
            while scan < remarks.len() {
                let b = remarks.as_bytes()[scan];
                if b == b';' {
                    let mut after_semi = scan + 1;
                    while after_semi < remarks.len() {
                        let ch = remarks[after_semi..].chars().next().unwrap();
                        if ch.is_whitespace() {
                            after_semi += ch.len_utf8();
                        } else {
                            break;
                        }
                    }
                    if starts_with_ignore_ascii_case(&remarks[after_semi..], "registered in") {
                        found = Some(after_semi + "registered in".len() - pos);
                    }
                    break;
                }
                scan += remarks[scan..].chars().next().unwrap().len_utf8();
            }
            found
        } else {
            None
        };

        if let Some(kw_len) = matched_kw_len {
            let cap_start = skip_ws_opt_colon_ws(remarks, pos + kw_len);
            let mut cap_end = cap_start;
            while cap_end < remarks.len() {
                let b = remarks.as_bytes()[cap_end];
                if matches!(b, b';' | b'.' | b'(' | b')') {
                    break;
                }
                cap_end += remarks[cap_end..].chars().next().unwrap().len_utf8();
            }
            if cap_end > cap_start {
                if let Some(c) = country_code(&remarks[cap_start..cap_end]) {
                    push_unique(c);
                }
                pos = cap_end;
                continue;
            }
        }
        pos += tail.chars().next().unwrap().len_utf8();
    }

    // 2. /\bPOB\s+([^;]+)/g
    let bytes = remarks.as_bytes();
    let mut i = 0usize;
    while i + 4 <= bytes.len() {
        let word_before = i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if !word_before && &bytes[i..i + 3] == b"POB" {
            let mut ws_end = i + 3;
            while ws_end < bytes.len() {
                let ch = remarks[ws_end..].chars().next().unwrap();
                if ch.is_whitespace() {
                    ws_end += ch.len_utf8();
                } else {
                    break;
                }
            }
            if ws_end > i + 3 && ws_end < bytes.len() {
                let mut end = ws_end;
                while end < bytes.len() && bytes[end] != b';' {
                    end += 1;
                }
                if end > ws_end {
                    let cap = &remarks[ws_end..end];
                    let last_part = cap.rsplit(',').next().unwrap_or("");
                    if let Some(c) = country_code(last_part) {
                        push_unique(c);
                    }
                    i = end;
                    continue;
                }
            }
        }
        i += remarks[i..].chars().next().unwrap().len_utf8();
    }

    out
}

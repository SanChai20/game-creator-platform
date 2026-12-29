use std::collections::HashMap;

use serde::{Deserialize, Serialize, Serializer};

use crate::csl::{EntryType, ListCode};
use crate::format::{prefix_key_for_token, LoadedIndex};
use crate::normalize::{
    has_non_latin, is_noise, jaro_winkler, normalize_into, phonetic_key_bytes, tokens_into,
    NAME_MIN, WORD_MIN,
};
use crate::translit::transliteration_variants;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MatchLevel {
    Review,
    Logged,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ListedNameView {
    pub uid: String,
    pub list: ListCode,
    pub etype: EntryType,
    pub name: String,
    pub norm: String,
    pub countries: String,
    pub programs: String,
    pub primary: String,
}

fn serialize_js_f64<S: Serializer>(v: &f64, s: S) -> Result<S::Ok, S::Error> {
    if v.is_finite() && *v == (*v as i64) as f64 {
        s.serialize_i64(*v as i64)
    } else {
        s.serialize_f64(*v)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchResult {
    pub name: ListedNameView,
    pub screened: String,
    #[serde(serialize_with = "serialize_js_f64")]
    pub score: f64,
    pub country_match: bool,
    pub level: MatchLevel,
}

#[derive(Debug, Clone)]
pub struct ScreenQuery<'a> {
    pub names: &'a [String],
    pub countries: &'a [String],
    pub etype: EntryType,
    pub expand_non_latin: bool,
}

/// Reusable scratch buffers for zero-allocation hot screening.
pub struct ScreeningScratch {
    visited_gen: Vec<u32>,
    gen: u32,
    candidates: Vec<u32>,
    norm_buf: String,
    // Packed query tokens per distinct normalized name: (norm, Vec<(word_range, ph, ph_len)>)
    mine_norms: Vec<String>,
    mine_tok_ranges: Vec<(usize, usize)>,
    mine_tok_words: Vec<(usize, usize, [u8; 6], u8)>,
    cc_codes: Vec<[u8; 2]>,
    seen_prefixes: Vec<[u8; 2]>,
    seen_ph: Vec<([u8; 6], u8)>,
    used_buf: Vec<bool>,
    expanded_names: Vec<String>,
}

impl Default for ScreeningScratch {
    fn default() -> Self {
        Self::new()
    }
}

impl ScreeningScratch {
    pub fn new() -> Self {
        Self {
            visited_gen: Vec::new(),
            gen: 0,
            candidates: Vec::with_capacity(512),
            norm_buf: String::with_capacity(128),
            mine_norms: Vec::with_capacity(8),
            mine_tok_ranges: Vec::with_capacity(8),
            mine_tok_words: Vec::with_capacity(32),
            cc_codes: Vec::with_capacity(8),
            seen_prefixes: Vec::with_capacity(16),
            seen_ph: Vec::with_capacity(16),
            used_buf: Vec::with_capacity(32),
            expanded_names: Vec::with_capacity(8),
        }
    }

    #[inline]
    fn prepare_visited(&mut self, name_count: usize) {
        if self.visited_gen.len() < name_count {
            self.visited_gen.resize(name_count, 0);
        }
    }

    #[inline]
    fn next_gen(&mut self) -> u32 {
        if self.gen == u32::MAX {
            self.visited_gen.fill(0);
            self.gen = 1;
        } else {
            self.gen += 1;
        }
        self.gen
    }
}

#[inline]
fn name_score_against_record(
    norm_str: &str,
    q_toks: &[(usize, usize, [u8; 6], u8)],
    ix: &LoadedIndex<'_>,
    rec_tok_start: u32,
    rec_tok_count: u16,
    used_buf: &mut Vec<bool>,
) -> f64 {
    let q_len = q_toks.len();
    let r_len = rec_tok_count as usize;
    if q_len == 0 || r_len == 0 {
        return 0.0;
    }

    let q_is_shorter = q_len <= r_len;
    let (s_len, l_len) = if q_is_shorter {
        (q_len, r_len)
    } else {
        (r_len, q_len)
    };

    if s_len == 1 {
        if l_len != 1 {
            return 0.0;
        }
        let Some(&(qs, qe, _, _)) = q_toks.first() else {
            return 0.0;
        };
        let Some(qw) = norm_str.get(qs..qe) else {
            return 0.0;
        };
        let (rw, _, _) = ix.token_at(rec_tok_start);
        return if qw.len() >= 4 && qw == rw { 1.0 } else { 0.0 };
    }

    if (s_len as f64) / (l_len as f64) < 0.5 {
        return 0.0;
    }

    // Check if every token in shorter side is noise
    let shorter_all_noise = if q_is_shorter {
        q_toks
            .iter()
            .all(|&(s, e, _, _)| is_noise(norm_str.get(s..e).unwrap_or("")))
    } else {
        (0..r_len).all(|j| {
            let Some(tok_idx) = u32::try_from(j)
                .ok()
                .and_then(|off| rec_tok_start.checked_add(off))
            else {
                return false;
            };
            let (rw, _, _) = ix.token_at(tok_idx);
            is_noise(rw)
        })
    };
    if shorter_all_noise && s_len != l_len {
        return 0.0;
    }

    let mut used_stack = [false; 64];
    let used: &mut [bool] = if l_len <= 64 {
        used_stack[..l_len].fill(false);
        &mut used_stack[..l_len]
    } else {
        used_buf.clear();
        used_buf.resize(l_len, false);
        used_buf.as_mut_slice()
    };

    let mut sum = 0.0f64;

    if q_is_shorter {
        for &(qs, qe, qph, qph_len) in q_toks {
            let Some(w) = norm_str.get(qs..qe) else {
                return 0.0;
            };
            let mut best = 0.0f64;
            let mut at: Option<usize> = None;
            for j in 0..r_len {
                if used.get(j).copied().unwrap_or(true) {
                    continue;
                }
                let Some(tok_idx) = u32::try_from(j)
                    .ok()
                    .and_then(|off| rec_tok_start.checked_add(off))
                else {
                    return 0.0;
                };
                let (lj, rph, rph_len) = ix.token_at(tok_idx);
                let mut v = 0.0f64;
                if w.len() <= 3 || lj.len() <= 3 {
                    if w == lj {
                        v = 1.0;
                    }
                } else {
                    let jw = jaro_winkler(w, lj);
                    let same_ph = qph_len >= 3
                        && qph_len == rph_len
                        && qph
                            .get(..qph_len as usize)
                            .zip(rph.get(..rph_len as usize))
                            .is_some_and(|(a, b)| a == b);
                    if same_ph && jw >= 0.70 {
                        v = jw.max(0.95);
                    } else {
                        let min_len = w.len().min(lj.len());
                        if w.len().abs_diff(lj.len()) <= 1.max(min_len / 4) {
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
            if let Some(slot) = at.and_then(|idx| used.get_mut(idx)) {
                *slot = true;
            }
            sum += best;
        }
    } else {
        for i in 0..r_len {
            let Some(tok_idx) = u32::try_from(i)
                .ok()
                .and_then(|off| rec_tok_start.checked_add(off))
            else {
                return 0.0;
            };
            let (w, wph, wph_len) = ix.token_at(tok_idx);
            let mut best = 0.0f64;
            let mut at: Option<usize> = None;
            for (j, &(qs, qe, qph, qph_len)) in q_toks.iter().enumerate() {
                if used.get(j).copied().unwrap_or(true) {
                    continue;
                }
                let Some(lj) = norm_str.get(qs..qe) else {
                    return 0.0;
                };
                let mut v = 0.0f64;
                if w.len() <= 3 || lj.len() <= 3 {
                    if w == lj {
                        v = 1.0;
                    }
                } else {
                    let jw = jaro_winkler(w, lj);
                    let same_ph = wph_len >= 3
                        && wph_len == qph_len
                        && wph
                            .get(..wph_len as usize)
                            .zip(qph.get(..qph_len as usize))
                            .is_some_and(|(a, b)| a == b);
                    if same_ph && jw >= 0.70 {
                        v = jw.max(0.95);
                    } else {
                        let min_len = w.len().min(lj.len());
                        if w.len().abs_diff(lj.len()) <= 1.max(min_len / 4) {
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
            if let Some(slot) = at.and_then(|idx| used.get_mut(idx)) {
                *slot = true;
            }
            sum += best;
        }
    }

    let score = sum / (s_len as f64);
    if score >= NAME_MIN {
        score
    } else {
        0.0
    }
}

#[inline]
fn record_matches_country(countries_csv: &str, cc_codes: &[[u8; 2]]) -> bool {
    if countries_csv.is_empty() || cc_codes.is_empty() {
        return false;
    }
    for part in countries_csv.split(',') {
        let pb = part.as_bytes();
        if pb.len() == 2 {
            let code = [pb[0], pb[1]];
            if cc_codes.contains(&code) {
                return true;
            }
        }
    }
    false
}

/// Zero-allocation screening of one creator against a `LoadedIndex` using reusable `ScreeningScratch`.
pub fn screen_one(
    ix: &LoadedIndex<'_>,
    query: &ScreenQuery<'_>,
    scratch: &mut ScreeningScratch,
) -> Vec<MatchResult> {
    scratch.prepare_visited(ix.name_count());
    scratch.mine_norms.clear();
    scratch.mine_tok_ranges.clear();
    scratch.mine_tok_words.clear();
    scratch.cc_codes.clear();
    scratch.expanded_names.clear();

    for c in query.countries {
        let trimmed = c.to_ascii_uppercase();
        let b = trimmed.as_bytes();
        if b.len() == 2 && b[0].is_ascii_uppercase() && b[1].is_ascii_uppercase() {
            let code = [b[0], b[1]];
            if !scratch.cc_codes.contains(&code) {
                scratch.cc_codes.push(code);
            }
        }
    }

    for n in query.names {
        scratch.expanded_names.push(n.clone());
    }
    if query.expand_non_latin {
        for n in query.names {
            if has_non_latin(n) {
                for v in transliteration_variants(n) {
                    scratch.expanded_names.push(v);
                }
            }
        }
    }

    // Deduplicate normalized names in insertion order and extract tokens
    for raw in &scratch.expanded_names {
        normalize_into(raw, &mut scratch.norm_buf);
        if scratch.norm_buf.is_empty() {
            continue;
        }
        if scratch.mine_norms.iter().any(|s| s == &scratch.norm_buf) {
            continue;
        }

        let norm_owned = scratch.norm_buf.clone();
        let mut all = Vec::new();
        let mut out = Vec::new();
        let mut with_p = Vec::new();
        tokens_into(&norm_owned, &mut out, &mut all, &mut with_p);
        if out.is_empty() {
            continue;
        }

        let tok_start = scratch.mine_tok_words.len();
        let base_ptr = norm_owned.as_ptr() as usize;
        for w in out {
            let ws = (w.as_ptr() as usize) - base_ptr;
            let we = ws + w.len();
            let (ph, ph_len) = if w.len() >= 4 {
                phonetic_key_bytes(w)
            } else {
                ([0; 6], 0)
            };
            scratch.mine_tok_words.push((ws, we, ph, ph_len as u8));
        }
        let tok_end = scratch.mine_tok_words.len();
        scratch.mine_norms.push(norm_owned);
        scratch.mine_tok_ranges.push((tok_start, tok_end));
    }

    struct BestEntry {
        rec_idx: u32,
        screened_idx: usize,
        score: f64,
        country_match: bool,
        level: MatchLevel,
    }

    let mut best_order: Vec<(String, BestEntry)> = Vec::new();
    let mut best_map: HashMap<(String, String), usize> = HashMap::new();

    for m_idx in 0..scratch.mine_norms.len() {
        let gen = scratch.next_gen();
        scratch.candidates.clear();
        scratch.seen_prefixes.clear();
        scratch.seen_ph.clear();

        let Some(&(ts, te)) = scratch.mine_tok_ranges.get(m_idx) else {
            continue;
        };
        let Some(norm_str) = scratch.mine_norms.get(m_idx).map(String::as_str) else {
            continue;
        };
        let Some(q_toks) = scratch.mine_tok_words.get(ts..te) else {
            continue;
        };

        // 1. 2-char prefix postings (deduplicated per query)
        for &(ws, we, _, _) in q_toks {
            let Some(tok_str) = norm_str.get(ws..we) else {
                continue;
            };
            let pk = prefix_key_for_token(tok_str);
            if scratch.seen_prefixes.contains(&pk) {
                continue;
            }
            scratch.seen_prefixes.push(pk);
            for rec_idx in ix.prefix_postings(pk) {
                if let Some(slot) = scratch.visited_gen.get_mut(rec_idx as usize) {
                    if *slot != gen {
                        *slot = gen;
                        scratch.candidates.push(rec_idx);
                    }
                }
            }
        }

        // 2. Phonetic postings for tokens with len >= 4
        for &(ws, we, ph, ph_len) in q_toks {
            if we.saturating_sub(ws) < 4 || ph_len == 0 {
                continue;
            }
            let Some(ph_slice) = ph.get(..ph_len as usize) else {
                continue;
            };
            let already = scratch
                .seen_ph
                .iter()
                .any(|(ep, el)| *el == ph_len && ep.get(..*el as usize) == Some(ph_slice));
            if already {
                continue;
            }
            scratch.seen_ph.push((ph, ph_len));
            for rec_idx in ix.phonetic_postings(ph_slice) {
                if let Some(slot) = scratch.visited_gen.get_mut(rec_idx as usize) {
                    if *slot != gen {
                        *slot = gen;
                        scratch.candidates.push(rec_idx);
                    }
                }
            }
        }

        // 3. Score candidates with zero heap allocation inside the loop
        for i in 0..scratch.candidates.len() {
            let Some(&rec_idx) = scratch.candidates.get(i) else {
                break;
            };
            if !ix.record_etype(rec_idx).matches(query.etype) {
                continue;
            }
            let (rec_tok_start, rec_tok_count) = ix.record_token_span(rec_idx);
            let raw_score = name_score_against_record(
                norm_str,
                q_toks,
                ix,
                rec_tok_start,
                rec_tok_count,
                &mut scratch.used_buf,
            );
            if raw_score == 0.0 {
                continue;
            }

            let score = (raw_score * 1000.0).round() / 1000.0;
            let country_match = record_matches_country(ix.record_countries(rec_idx), &scratch.cc_codes);
            let level = if country_match {
                MatchLevel::Review
            } else {
                MatchLevel::Logged
            };

            let uid = ix.record_uid(rec_idx);
            let rec_norm = ix.record_norm(rec_idx);

            let key_pair = (uid.to_string(), rec_norm.to_string());
            if let Some(&existing_pos) = best_map.get(&key_pair) {
                let had = &mut best_order[existing_pos].1;
                let better = (level == MatchLevel::Review && had.level != MatchLevel::Review)
                    || (level == had.level && score > had.score);
                if better {
                    had.rec_idx = rec_idx;
                    had.screened_idx = m_idx;
                    had.score = score;
                    had.country_match = country_match;
                    had.level = level;
                }
            } else {
                let pos = best_order.len();
                best_map.insert(key_pair, pos);
                best_order.push((
                    uid.to_string(),
                    BestEntry {
                        rec_idx,
                        screened_idx: m_idx,
                        score,
                        country_match,
                        level,
                    },
                ));
            }
        }
    }

    let mut out: Vec<MatchResult> = best_order
        .into_iter()
        .map(|(_, b)| MatchResult {
            name: ListedNameView {
                uid: ix.record_uid(b.rec_idx).to_string(),
                list: ix.record_list(b.rec_idx),
                etype: ix.record_etype(b.rec_idx),
                name: ix.record_name(b.rec_idx).to_string(),
                norm: ix.record_norm(b.rec_idx).to_string(),
                countries: ix.record_countries(b.rec_idx).to_string(),
                programs: ix.record_programs(b.rec_idx).to_string(),
                primary: ix.record_primary(b.rec_idx).to_string(),
            },
            screened: scratch.mine_norms[b.screened_idx].clone(),
            score: b.score,
            country_match: b.country_match,
            level: b.level,
        })
        .collect();

    out.sort_by(|x, y| match (x.level, y.level) {
        (MatchLevel::Review, MatchLevel::Logged) => std::cmp::Ordering::Less,
        (MatchLevel::Logged, MatchLevel::Review) => std::cmp::Ordering::Greater,
        _ => y
            .score
            .partial_cmp(&x.score)
            .unwrap_or(std::cmp::Ordering::Equal),
    });

    out
}

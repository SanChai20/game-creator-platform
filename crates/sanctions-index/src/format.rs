use std::collections::{BTreeMap, HashMap};

use sha2::{Digest, Sha256};

use crate::csl::{EntryType, ListCode, ListedName};
use crate::normalize::{phonetic_key_bytes, tokens};

pub const HCSX_MAGIC: &[u8; 4] = b"HCSX";
pub const HCSX_VERSION: u32 = 1;
pub const HEADER_SIZE: usize = 80;
pub const NAME_RECORD_SIZE: usize = 48;
pub const TOKEN_RECORD_SIZE: usize = 16;
pub const PREFIX_BUCKET_SIZE: usize = 12;
pub const PHONETIC_BUCKET_SIZE: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexHeader {
    pub version: u32,
    pub version_hash: u64,
    pub entry_count: u32,
    pub name_count: u32,
    pub token_count: u32,
    pub prefix_bucket_count: u32,
    pub prefix_posting_count: u32,
    pub phonetic_bucket_count: u32,
    pub phonetic_posting_count: u32,
    pub string_pool_len: u32,
    pub records_off: u32,
    pub tokens_off: u32,
    pub prefix_buckets_off: u32,
    pub prefix_postings_off: u32,
    pub phonetic_buckets_off: u32,
    pub phonetic_postings_off: u32,
    pub string_pool_off: u32,
    pub flags: u32,
}

#[inline]
fn get_u16_le(b: &[u8], off: usize) -> Option<u16> {
    let end = off.checked_add(2)?;
    let s = b.get(off..end)?;
    Some(u16::from_le_bytes([s[0], s[1]]))
}

#[inline]
fn get_u32_le(b: &[u8], off: usize) -> Option<u32> {
    let end = off.checked_add(4)?;
    let s = b.get(off..end)?;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

#[inline]
fn get_u64_le(b: &[u8], off: usize) -> Option<u64> {
    let end = off.checked_add(8)?;
    let s = b.get(off..end)?;
    Some(u64::from_le_bytes([
        s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
    ]))
}

#[inline]
fn checked_section<'a>(
    bytes: &'a [u8],
    off: u32,
    count: u32,
    elem_size: usize,
    label: &str,
) -> Result<&'a [u8], String> {
    let start = off as usize;
    let byte_len = (count as usize)
        .checked_mul(elem_size)
        .ok_or_else(|| format!("{label} size overflow"))?;
    let end = start
        .checked_add(byte_len)
        .ok_or_else(|| format!("{label} end overflow"))?;
    bytes
        .get(start..end)
        .ok_or_else(|| format!("{label} out of bounds ({end} > {})", bytes.len()))
}

#[inline]
fn check_pool_span(string_pool: &str, off: u32, len: u16, label: &str) -> Result<(), String> {
    let start = off as usize;
    let end = start
        .checked_add(len as usize)
        .ok_or_else(|| format!("{label} string span overflow"))?;
    if string_pool.get(start..end).is_none() {
        return Err(format!(
            "{label} string span ({off}, {len}) out of bounds or invalid UTF-8 char boundary (pool len {})",
            string_pool.len()
        ));
    }
    Ok(())
}

/// Zero-copy view over a compiled `HCSX` v1 binary index buffer.
pub struct LoadedIndex<'a> {
    pub bytes: &'a [u8],
    pub header: IndexHeader,
    records: &'a [u8],
    tokens: &'a [u8],
    prefix_buckets: &'a [u8],
    prefix_postings: &'a [u8],
    phonetic_buckets: &'a [u8],
    phonetic_postings: &'a [u8],
    string_pool: &'a str,
}

impl<'a> LoadedIndex<'a> {
    pub fn from_bytes(bytes: &'a [u8]) -> Result<Self, String> {
        if bytes.len() < HEADER_SIZE {
            return Err(format!("index too small ({} < {HEADER_SIZE})", bytes.len()));
        }
        if bytes.get(0..4) != Some(HCSX_MAGIC.as_slice()) {
            return Err("invalid HCSX magic".to_string());
        }
        let version = get_u32_le(bytes, 4).ok_or_else(|| "truncated header version".to_string())?;
        if version != HCSX_VERSION {
            return Err(format!("unsupported HCSX version {version}"));
        }
        let header = IndexHeader {
            version,
            version_hash: get_u64_le(bytes, 8).ok_or_else(|| "truncated header".to_string())?,
            entry_count: get_u32_le(bytes, 16).ok_or_else(|| "truncated header".to_string())?,
            name_count: get_u32_le(bytes, 20).ok_or_else(|| "truncated header".to_string())?,
            token_count: get_u32_le(bytes, 24).ok_or_else(|| "truncated header".to_string())?,
            prefix_bucket_count: get_u32_le(bytes, 28).ok_or_else(|| "truncated header".to_string())?,
            prefix_posting_count: get_u32_le(bytes, 32).ok_or_else(|| "truncated header".to_string())?,
            phonetic_bucket_count: get_u32_le(bytes, 36).ok_or_else(|| "truncated header".to_string())?,
            phonetic_posting_count: get_u32_le(bytes, 40).ok_or_else(|| "truncated header".to_string())?,
            string_pool_len: get_u32_le(bytes, 44).ok_or_else(|| "truncated header".to_string())?,
            records_off: get_u32_le(bytes, 48).ok_or_else(|| "truncated header".to_string())?,
            tokens_off: get_u32_le(bytes, 52).ok_or_else(|| "truncated header".to_string())?,
            prefix_buckets_off: get_u32_le(bytes, 56).ok_or_else(|| "truncated header".to_string())?,
            prefix_postings_off: get_u32_le(bytes, 60).ok_or_else(|| "truncated header".to_string())?,
            phonetic_buckets_off: get_u32_le(bytes, 64).ok_or_else(|| "truncated header".to_string())?,
            phonetic_postings_off: get_u32_le(bytes, 68).ok_or_else(|| "truncated header".to_string())?,
            string_pool_off: get_u32_le(bytes, 72).ok_or_else(|| "truncated header".to_string())?,
            flags: get_u32_le(bytes, 76).ok_or_else(|| "truncated header".to_string())?,
        };

        let records = checked_section(bytes, header.records_off, header.name_count, NAME_RECORD_SIZE, "records")?;
        let tokens = checked_section(bytes, header.tokens_off, header.token_count, TOKEN_RECORD_SIZE, "tokens")?;
        let prefix_buckets = checked_section(
            bytes,
            header.prefix_buckets_off,
            header.prefix_bucket_count,
            PREFIX_BUCKET_SIZE,
            "prefix_buckets",
        )?;
        let prefix_postings = checked_section(
            bytes,
            header.prefix_postings_off,
            header.prefix_posting_count,
            4,
            "prefix_postings",
        )?;
        let phonetic_buckets = checked_section(
            bytes,
            header.phonetic_buckets_off,
            header.phonetic_bucket_count,
            PHONETIC_BUCKET_SIZE,
            "phonetic_buckets",
        )?;
        let phonetic_postings = checked_section(
            bytes,
            header.phonetic_postings_off,
            header.phonetic_posting_count,
            4,
            "phonetic_postings",
        )?;
        let pool_bytes = checked_section(
            bytes,
            header.string_pool_off,
            header.string_pool_len,
            1,
            "string_pool",
        )?;
        let string_pool =
            std::str::from_utf8(pool_bytes).map_err(|e| format!("invalid utf8 in string_pool: {e}"))?;

        // Validate every NameRecord's string spans and token range.
        for (i, rec) in records.chunks_exact(NAME_RECORD_SIZE).enumerate() {
            let uid_off = get_u32_le(rec, 0).ok_or_else(|| format!("record {i} truncated"))?;
            let uid_len = get_u16_le(rec, 4).ok_or_else(|| format!("record {i} truncated"))?;
            check_pool_span(string_pool, uid_off, uid_len, "record.uid")?;

            let name_off = get_u32_le(rec, 8).ok_or_else(|| format!("record {i} truncated"))?;
            let name_len = get_u16_le(rec, 12).ok_or_else(|| format!("record {i} truncated"))?;
            check_pool_span(string_pool, name_off, name_len, "record.raw_name")?;

            let norm_off = get_u32_le(rec, 14).ok_or_else(|| format!("record {i} truncated"))?;
            let norm_len = get_u16_le(rec, 18).ok_or_else(|| format!("record {i} truncated"))?;
            check_pool_span(string_pool, norm_off, norm_len, "record.norm_name")?;

            let countries_off = get_u32_le(rec, 20).ok_or_else(|| format!("record {i} truncated"))?;
            let countries_len = get_u16_le(rec, 24).ok_or_else(|| format!("record {i} truncated"))?;
            check_pool_span(string_pool, countries_off, countries_len, "record.countries")?;

            let program_off = get_u32_le(rec, 26).ok_or_else(|| format!("record {i} truncated"))?;
            let program_len = get_u16_le(rec, 30).ok_or_else(|| format!("record {i} truncated"))?;
            check_pool_span(string_pool, program_off, program_len, "record.program")?;

            let primary_off = get_u32_le(rec, 32).ok_or_else(|| format!("record {i} truncated"))?;
            let primary_len = get_u16_le(rec, 36).ok_or_else(|| format!("record {i} truncated"))?;
            check_pool_span(string_pool, primary_off, primary_len, "record.primary")?;

            let tok_start = get_u32_le(rec, 38).ok_or_else(|| format!("record {i} truncated"))?;
            let tok_count = get_u16_le(rec, 42).ok_or_else(|| format!("record {i} truncated"))?;
            let tok_end = tok_start
                .checked_add(tok_count as u32)
                .ok_or_else(|| format!("record {i} token span overflow"))?;
            if tok_end > header.token_count {
                return Err(format!(
                    "record {i} token span ({tok_start}..{tok_end}) exceeds token_count ({})",
                    header.token_count
                ));
            }
        }

        // Validate every TokenRecord's string span and inline phonetic length.
        for (i, tok) in tokens.chunks_exact(TOKEN_RECORD_SIZE).enumerate() {
            let off = get_u32_le(tok, 0).ok_or_else(|| format!("token {i} truncated"))?;
            let len = get_u16_le(tok, 4).ok_or_else(|| format!("token {i} truncated"))?;
            check_pool_span(string_pool, off, len, "token.text")?;
            let ph_len = tok[12];
            if ph_len > 6 {
                return Err(format!("token {i} phonetic key length {ph_len} > 6"));
            }
        }

        // Validate every prefix bucket's sorted key and posting span.
        let mut prev_prefix_key: Option<[u8; 2]> = None;
        for (i, bucket) in prefix_buckets.chunks_exact(PREFIX_BUCKET_SIZE).enumerate() {
            let key = [bucket[0], bucket[1]];
            if let Some(prev) = prev_prefix_key {
                if key < prev {
                    return Err(format!(
                        "prefix_bucket {i} out of sorted order ({key:?} < {prev:?})"
                    ));
                }
            }
            prev_prefix_key = Some(key);

            let start = get_u32_le(bucket, 4).ok_or_else(|| format!("prefix_bucket {i} truncated"))?;
            let len = get_u32_le(bucket, 8).ok_or_else(|| format!("prefix_bucket {i} truncated"))?;
            let end = start
                .checked_add(len)
                .ok_or_else(|| format!("prefix_bucket {i} posting span overflow"))?;
            if end > header.prefix_posting_count {
                return Err(format!(
                    "prefix_bucket {i} posting span ({start}..{end}) exceeds prefix_posting_count ({})",
                    header.prefix_posting_count
                ));
            }
        }

        // Validate every prefix posting record index.
        for (i, chunk) in prefix_postings.chunks_exact(4).enumerate() {
            let rec_idx = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if rec_idx >= header.name_count {
                return Err(format!(
                    "prefix_posting {i} rec_idx {rec_idx} >= name_count ({})",
                    header.name_count
                ));
            }
        }

        // Validate every phonetic bucket's inline key length, sorted key, and posting span.
        let mut prev_phonetic_key: Option<&[u8]> = None;
        for (i, bucket) in phonetic_buckets.chunks_exact(PHONETIC_BUCKET_SIZE).enumerate() {
            let b_len = bucket[6];
            if b_len > 6 {
                return Err(format!("phonetic_bucket {i} key length {b_len} > 6"));
            }
            let b_key = &bucket[..b_len as usize];
            if let Some(prev) = prev_phonetic_key {
                if b_key < prev {
                    return Err(format!(
                        "phonetic_bucket {i} out of sorted order ({b_key:?} < {prev:?})"
                    ));
                }
            }
            prev_phonetic_key = Some(b_key);

            let start = get_u32_le(bucket, 8).ok_or_else(|| format!("phonetic_bucket {i} truncated"))?;
            let len = get_u32_le(bucket, 12).ok_or_else(|| format!("phonetic_bucket {i} truncated"))?;
            let end = start
                .checked_add(len)
                .ok_or_else(|| format!("phonetic_bucket {i} posting span overflow"))?;
            if end > header.phonetic_posting_count {
                return Err(format!(
                    "phonetic_bucket {i} posting span ({start}..{end}) exceeds phonetic_posting_count ({})",
                    header.phonetic_posting_count
                ));
            }
        }

        // Validate every phonetic posting record index.
        for (i, chunk) in phonetic_postings.chunks_exact(4).enumerate() {
            let rec_idx = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if rec_idx >= header.name_count {
                return Err(format!(
                    "phonetic_posting {i} rec_idx {rec_idx} >= name_count ({})",
                    header.name_count
                ));
            }
        }

        Ok(Self {
            bytes,
            header,
            records,
            tokens,
            prefix_buckets,
            prefix_postings,
            phonetic_buckets,
            phonetic_postings,
            string_pool,
        })
    }

    #[inline]
    pub fn pool_str(&self, off: u32, len: u16) -> &'a str {
        let start = off as usize;
        let Some(end) = start.checked_add(len as usize) else {
            return "";
        };
        self.string_pool.get(start..end).unwrap_or("")
    }

    #[inline]
    pub fn name_count(&self) -> usize {
        self.header.name_count as usize
    }

    #[inline]
    fn record_slice(&self, idx: u32) -> Option<&'a [u8]> {
        let base = (idx as usize).checked_mul(NAME_RECORD_SIZE)?;
        let end = base.checked_add(NAME_RECORD_SIZE)?;
        self.records.get(base..end)
    }

    #[inline]
    fn record_pool_str(&self, idx: u32, off_field: usize, len_field: usize) -> &'a str {
        let Some(rec) = self.record_slice(idx) else {
            return "";
        };
        let (Some(off), Some(len)) = (get_u32_le(rec, off_field), get_u16_le(rec, len_field)) else {
            return "";
        };
        self.pool_str(off, len)
    }

    #[inline]
    pub fn record_etype(&self, idx: u32) -> EntryType {
        let Some(v) = self
            .record_slice(idx)
            .and_then(|rec| rec.get(7))
            .copied()
        else {
            return EntryType::Any;
        };
        EntryType::from_u8(v)
    }

    #[inline]
    pub fn record_list(&self, idx: u32) -> ListCode {
        let Some(v) = self
            .record_slice(idx)
            .and_then(|rec| rec.get(6))
            .copied()
        else {
            return ListCode::DPL;
        };
        ListCode::from_u8(v)
    }

    #[inline]
    pub fn record_uid(&self, idx: u32) -> &'a str {
        self.record_pool_str(idx, 0, 4)
    }

    #[inline]
    pub fn record_name(&self, idx: u32) -> &'a str {
        self.record_pool_str(idx, 8, 12)
    }

    #[inline]
    pub fn record_norm(&self, idx: u32) -> &'a str {
        self.record_pool_str(idx, 14, 18)
    }

    #[inline]
    pub fn record_countries(&self, idx: u32) -> &'a str {
        self.record_pool_str(idx, 20, 24)
    }

    #[inline]
    pub fn record_programs(&self, idx: u32) -> &'a str {
        self.record_pool_str(idx, 26, 30)
    }

    #[inline]
    pub fn record_primary(&self, idx: u32) -> &'a str {
        self.record_pool_str(idx, 32, 36)
    }

    #[inline]
    pub fn record_token_span(&self, idx: u32) -> (u32, u16) {
        let Some(rec) = self.record_slice(idx) else {
            return (0, 0);
        };
        let (Some(start), Some(count)) = (get_u32_le(rec, 38), get_u16_le(rec, 42)) else {
            return (0, 0);
        };
        (start, count)
    }

    #[inline]
    pub fn token_at(&self, tok_idx: u32) -> (&'a str, [u8; 6], u8) {
        let Some(base) = (tok_idx as usize).checked_mul(TOKEN_RECORD_SIZE) else {
            return ("", [0; 6], 0);
        };
        let Some(end) = base.checked_add(TOKEN_RECORD_SIZE) else {
            return ("", [0; 6], 0);
        };
        let Some(rec) = self.tokens.get(base..end) else {
            return ("", [0; 6], 0);
        };
        let off = u32::from_le_bytes([rec[0], rec[1], rec[2], rec[3]]);
        let len = u16::from_le_bytes([rec[4], rec[5]]);
        let ph = [rec[6], rec[7], rec[8], rec[9], rec[10], rec[11]];
        let ph_len = rec[12].min(6);
        (self.pool_str(off, len), ph, ph_len)
    }

    pub fn prefix_postings(&self, key: [u8; 2]) -> PrefixPostingsIter<'a> {
        let n = self.header.prefix_bucket_count as usize;
        let mut lo = 0usize;
        let mut hi = n;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let Some(base) = mid.checked_mul(PREFIX_BUCKET_SIZE) else {
                break;
            };
            let Some(bucket) = base
                .checked_add(PREFIX_BUCKET_SIZE)
                .and_then(|end| self.prefix_buckets.get(base..end))
            else {
                break;
            };
            let k = [bucket[0], bucket[1]];
            match k.cmp(&key) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    let start = u32::from_le_bytes([bucket[4], bucket[5], bucket[6], bucket[7]]) as usize;
                    let len = u32::from_le_bytes([bucket[8], bucket[9], bucket[10], bucket[11]]) as usize;
                    let slice = start
                        .checked_add(len)
                        .and_then(|end| end.checked_mul(4))
                        .and_then(|byte_end| {
                            start
                                .checked_mul(4)
                                .and_then(|byte_start| self.prefix_postings.get(byte_start..byte_end))
                        })
                        .unwrap_or(&[]);
                    return PrefixPostingsIter { slice, pos: 0 };
                }
            }
        }
        PrefixPostingsIter { slice: &[], pos: 0 }
    }

    pub fn phonetic_postings(&self, key: &[u8]) -> PrefixPostingsIter<'a> {
        let mut k6 = [0u8; 6];
        let klen = key.len().min(6);
        k6[..klen].copy_from_slice(&key[..klen]);

        let n = self.header.phonetic_bucket_count as usize;
        let mut lo = 0usize;
        let mut hi = n;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let Some(base) = mid.checked_mul(PHONETIC_BUCKET_SIZE) else {
                break;
            };
            let Some(bucket) = base
                .checked_add(PHONETIC_BUCKET_SIZE)
                .and_then(|end| self.phonetic_buckets.get(base..end))
            else {
                break;
            };
            let b_len = bucket[6] as usize;
            let Some(b_key) = (b_len <= 6).then(|| bucket.get(..b_len)).flatten() else {
                break;
            };
            match b_key.cmp(&k6[..klen]) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    let start = u32::from_le_bytes([bucket[8], bucket[9], bucket[10], bucket[11]]) as usize;
                    let len = u32::from_le_bytes([bucket[12], bucket[13], bucket[14], bucket[15]]) as usize;
                    let slice = start
                        .checked_add(len)
                        .and_then(|end| end.checked_mul(4))
                        .and_then(|byte_end| {
                            start
                                .checked_mul(4)
                                .and_then(|byte_start| self.phonetic_postings.get(byte_start..byte_end))
                        })
                        .unwrap_or(&[]);
                    return PrefixPostingsIter { slice, pos: 0 };
                }
            }
        }
        PrefixPostingsIter { slice: &[], pos: 0 }
    }
}

pub struct PrefixPostingsIter<'a> {
    slice: &'a [u8],
    pos: usize,
}

impl<'a> Iterator for PrefixPostingsIter<'a> {
    type Item = u32;

    #[inline]
    fn next(&mut self) -> Option<u32> {
        let end = self.pos.checked_add(4)?;
        let chunk = self.slice.get(self.pos..end)?;
        self.pos = end;
        Some(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
    }
}

struct StringPoolBuilder {
    buf: Vec<u8>,
    intern: HashMap<String, (u32, u16)>,
}

impl StringPoolBuilder {
    fn new() -> Self {
        Self {
            buf: Vec::new(),
            intern: HashMap::new(),
        }
    }

    fn intern(&mut self, s: &str) -> (u32, u16) {
        if let Some(&existing) = self.intern.get(s) {
            return existing;
        }
        let off = self.buf.len() as u32;
        let len = s.len().min(u16::MAX as usize) as u16;
        self.buf.extend_from_slice(&s.as_bytes()[..len as usize]);
        self.intern.insert(s.to_string(), (off, len));
        (off, len)
    }
}

#[inline]
pub fn prefix_key_for_token(tok: &str) -> [u8; 2] {
    let b = tok.as_bytes();
    if b.len() >= 2 {
        [b[0], b[1]]
    } else if b.len() == 1 {
        [b[0], 0]
    } else {
        [0, 0]
    }
}

/// Compile `ListedName` slice into the flat `HCSX` v1 binary index.
pub fn build_index_bin(entry_count: usize, names: &[ListedName]) -> Vec<u8> {
    let mut pool = StringPoolBuilder::new();
    let mut records_buf = Vec::with_capacity(names.len() * NAME_RECORD_SIZE);
    let mut tokens_buf = Vec::with_capacity(names.len() * 3 * TOKEN_RECORD_SIZE);
    let mut by_prefix: BTreeMap<[u8; 2], Vec<u32>> = BTreeMap::new();
    let mut by_phonetic: BTreeMap<Vec<u8>, Vec<u32>> = BTreeMap::new();

    let mut token_count_total = 0u32;

    for (name_idx, n) in names.iter().enumerate() {
        let idx_u32 = name_idx as u32;
        let (uid_off, uid_len) = pool.intern(&n.uid);
        let (name_off, name_len) = pool.intern(&n.name);
        let (norm_off, norm_len) = pool.intern(&n.norm);
        let (countries_off, countries_len) = pool.intern(&n.countries);
        let (programs_off, programs_len) = pool.intern(&n.programs);
        let (primary_off, primary_len) = pool.intern(&n.primary);

        let norm_stored = &pool.buf[norm_off as usize..norm_off as usize + norm_len as usize];
        let norm_str = std::str::from_utf8(norm_stored).unwrap_or("");
        let toks = tokens(norm_str);

        let tok_start = token_count_total;
        let tok_count = toks.len().min(u16::MAX as usize) as u16;

        let mut seen_prefixes: Vec<[u8; 2]> = Vec::with_capacity(toks.len());
        let mut seen_phonetics: Vec<([u8; 6], usize)> = Vec::with_capacity(toks.len());

        for t in toks.iter().take(tok_count as usize) {
            // Compute byte offset of `t` inside `norm_str`
            let rel_off = (t.as_ptr() as usize) - (norm_str.as_ptr() as usize);
            let tok_off = norm_off + rel_off as u32;
            let tok_len = t.len() as u16;

            let (ph, ph_len) = if t.len() >= 4 {
                phonetic_key_bytes(t)
            } else {
                ([0; 6], 0)
            };

            // Write 16-byte TokenRecord
            tokens_buf.extend_from_slice(&tok_off.to_le_bytes());
            tokens_buf.extend_from_slice(&tok_len.to_le_bytes());
            tokens_buf.extend_from_slice(&ph);
            tokens_buf.push(ph_len as u8);
            tokens_buf.extend_from_slice(&[0u8; 3]);
            token_count_total += 1;

            let pk = prefix_key_for_token(t);
            if !seen_prefixes.contains(&pk) {
                seen_prefixes.push(pk);
                by_prefix.entry(pk).or_default().push(idx_u32);
            }

            if t.len() >= 4 && ph_len > 0 {
                let already = seen_phonetics
                    .iter()
                    .any(|(existing, elen)| *elen == ph_len && existing[..*elen] == ph[..ph_len]);
                if !already {
                    seen_phonetics.push((ph, ph_len));
                    by_phonetic
                        .entry(ph[..ph_len].to_vec())
                        .or_default()
                        .push(idx_u32);
                }
            }
        }

        // Write 48-byte NameRecord
        records_buf.extend_from_slice(&uid_off.to_le_bytes());
        records_buf.extend_from_slice(&uid_len.to_le_bytes());
        records_buf.push(n.list.as_u8());
        records_buf.push(n.etype.as_u8());
        records_buf.extend_from_slice(&name_off.to_le_bytes());
        records_buf.extend_from_slice(&name_len.to_le_bytes());
        records_buf.extend_from_slice(&norm_off.to_le_bytes());
        records_buf.extend_from_slice(&norm_len.to_le_bytes());
        records_buf.extend_from_slice(&countries_off.to_le_bytes());
        records_buf.extend_from_slice(&countries_len.to_le_bytes());
        records_buf.extend_from_slice(&programs_off.to_le_bytes());
        records_buf.extend_from_slice(&programs_len.to_le_bytes());
        records_buf.extend_from_slice(&primary_off.to_le_bytes());
        records_buf.extend_from_slice(&primary_len.to_le_bytes());
        records_buf.extend_from_slice(&tok_start.to_le_bytes());
        records_buf.extend_from_slice(&tok_count.to_le_bytes());
        records_buf.extend_from_slice(&0u16.to_le_bytes());
        records_buf.extend_from_slice(&0u16.to_le_bytes());
    }

    // Build prefix CSR tables
    let mut prefix_buckets_buf = Vec::with_capacity(by_prefix.len() * PREFIX_BUCKET_SIZE);
    let mut prefix_postings_buf = Vec::new();
    let mut prefix_posting_count = 0u32;
    for (key, postings) in &by_prefix {
        let start = prefix_posting_count;
        let len = postings.len() as u32;
        prefix_buckets_buf.extend_from_slice(key);
        prefix_buckets_buf.extend_from_slice(&0u16.to_le_bytes());
        prefix_buckets_buf.extend_from_slice(&start.to_le_bytes());
        prefix_buckets_buf.extend_from_slice(&len.to_le_bytes());
        for &p in postings {
            prefix_postings_buf.extend_from_slice(&p.to_le_bytes());
        }
        prefix_posting_count += len;
    }

    // Build phonetic CSR tables
    let mut phonetic_buckets_buf = Vec::with_capacity(by_phonetic.len() * PHONETIC_BUCKET_SIZE);
    let mut phonetic_postings_buf = Vec::new();
    let mut phonetic_posting_count = 0u32;
    for (key, postings) in &by_phonetic {
        let start = phonetic_posting_count;
        let len = postings.len() as u32;
        let mut k6 = [0u8; 6];
        let klen = key.len().min(6);
        k6[..klen].copy_from_slice(&key[..klen]);
        phonetic_buckets_buf.extend_from_slice(&k6);
        phonetic_buckets_buf.push(klen as u8);
        phonetic_buckets_buf.push(0);
        phonetic_buckets_buf.extend_from_slice(&start.to_le_bytes());
        phonetic_buckets_buf.extend_from_slice(&len.to_le_bytes());
        for &p in postings {
            phonetic_postings_buf.extend_from_slice(&p.to_le_bytes());
        }
        phonetic_posting_count += len;
    }

    let records_off = HEADER_SIZE as u32;
    let tokens_off = records_off + records_buf.len() as u32;
    let prefix_buckets_off = tokens_off + tokens_buf.len() as u32;
    let prefix_postings_off = prefix_buckets_off + prefix_buckets_buf.len() as u32;
    let phonetic_buckets_off = prefix_postings_off + prefix_postings_buf.len() as u32;
    let phonetic_postings_off = phonetic_buckets_off + phonetic_buckets_buf.len() as u32;
    let string_pool_off = phonetic_postings_off + phonetic_postings_buf.len() as u32;
    let total_len = string_pool_off as usize + pool.buf.len();

    // Hash payload sections for deterministic version_hash
    let mut hasher = Sha256::new();
    hasher.update(&(entry_count as u32).to_le_bytes());
    hasher.update(&(names.len() as u32).to_le_bytes());
    hasher.update(&records_buf);
    hasher.update(&tokens_buf);
    hasher.update(&pool.buf);
    let digest = hasher.finalize();
    let version_hash = u64::from_le_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ]);

    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(HCSX_MAGIC);
    out.extend_from_slice(&HCSX_VERSION.to_le_bytes());
    out.extend_from_slice(&version_hash.to_le_bytes());
    out.extend_from_slice(&(entry_count as u32).to_le_bytes());
    out.extend_from_slice(&(names.len() as u32).to_le_bytes());
    out.extend_from_slice(&token_count_total.to_le_bytes());
    out.extend_from_slice(&(by_prefix.len() as u32).to_le_bytes());
    out.extend_from_slice(&prefix_posting_count.to_le_bytes());
    out.extend_from_slice(&(by_phonetic.len() as u32).to_le_bytes());
    out.extend_from_slice(&phonetic_posting_count.to_le_bytes());
    out.extend_from_slice(&(pool.buf.len() as u32).to_le_bytes());
    out.extend_from_slice(&records_off.to_le_bytes());
    out.extend_from_slice(&tokens_off.to_le_bytes());
    out.extend_from_slice(&prefix_buckets_off.to_le_bytes());
    out.extend_from_slice(&prefix_postings_off.to_le_bytes());
    out.extend_from_slice(&phonetic_buckets_off.to_le_bytes());
    out.extend_from_slice(&phonetic_postings_off.to_le_bytes());
    out.extend_from_slice(&string_pool_off.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());

    out.extend_from_slice(&records_buf);
    out.extend_from_slice(&tokens_buf);
    out.extend_from_slice(&prefix_buckets_buf);
    out.extend_from_slice(&prefix_postings_buf);
    out.extend_from_slice(&phonetic_buckets_buf);
    out.extend_from_slice(&phonetic_postings_buf);
    out.extend_from_slice(&pool.buf);

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_valid_index() -> Vec<u8> {
        let names = vec![
            ListedName {
                uid: "1001".to_string(),
                list: ListCode::SDN,
                etype: EntryType::Individual,
                name: "Viktor Petrov".to_string(),
                norm: "viktor petrov".to_string(),
                countries: "RU".to_string(),
                programs: "UKRAINE-EO13661".to_string(),
                primary: "Viktor Petrov".to_string(),
            },
            ListedName {
                uid: "1002".to_string(),
                list: ListCode::EL,
                etype: EntryType::Entity,
                name: "Alpha Export Co".to_string(),
                norm: "alpha export co".to_string(),
                countries: "CN".to_string(),
                programs: "EAR".to_string(),
                primary: "Alpha Export Co".to_string(),
            },
        ];
        build_index_bin(2, &names)
    }

    fn write_u16(buf: &mut [u8], off: usize, v: u16) {
        buf[off..off + 2].copy_from_slice(&v.to_le_bytes());
    }

    fn write_u32(buf: &mut [u8], off: usize, v: u32) {
        buf[off..off + 4].copy_from_slice(&v.to_le_bytes());
    }

    #[test]
    fn rejects_truncated_index() {
        let valid = sample_valid_index();
        assert!(LoadedIndex::from_bytes(&valid).is_ok());

        for &cut in &[0usize, 3, 40, HEADER_SIZE - 1, HEADER_SIZE, valid.len() - 1] {
            let truncated = &valid[..cut];
            let err = LoadedIndex::from_bytes(truncated)
                .err()
                .expect("truncated index must fail");
            assert!(!err.is_empty());
        }
    }

    #[test]
    fn rejects_phonetic_bucket_len_gt_6_and_gt_16() {
        let base = sample_valid_index();
        let ix = LoadedIndex::from_bytes(&base).unwrap();
        assert!(ix.header.phonetic_bucket_count > 0);
        let ph_off = ix.header.phonetic_buckets_off as usize;

        for bad_len in [7u8, 16u8, 17u8, 255u8] {
            let mut mutated = base.clone();
            mutated[ph_off + 6] = bad_len;
            let err = LoadedIndex::from_bytes(&mutated)
                .err()
                .expect("phonetic bucket b_len > 6 must fail");
            assert!(
                err.contains("phonetic_bucket") && err.contains("> 6"),
                "unexpected error for b_len={bad_len}: {err}"
            );
        }
    }

    #[test]
    fn rejects_posting_span_overflow_and_oob() {
        let base = sample_valid_index();
        let ix = LoadedIndex::from_bytes(&base).unwrap();
        let pfx_off = ix.header.prefix_buckets_off as usize;
        let ph_off = ix.header.phonetic_buckets_off as usize;

        // prefix_buckets: start + len overflows u32::MAX
        let mut pfx_overflow = base.clone();
        write_u32(&mut pfx_overflow, pfx_off + 4, u32::MAX);
        write_u32(&mut pfx_overflow, pfx_off + 8, 1);
        assert!(LoadedIndex::from_bytes(&pfx_overflow).is_err());

        // prefix_buckets: start + len exceeds prefix_posting_count
        let mut pfx_oob = base.clone();
        write_u32(&mut pfx_oob, pfx_off + 4, ix.header.prefix_posting_count);
        write_u32(&mut pfx_oob, pfx_off + 8, 1);
        assert!(LoadedIndex::from_bytes(&pfx_oob).is_err());

        // phonetic_buckets: start + len overflows u32::MAX
        let mut ph_overflow = base.clone();
        write_u32(&mut ph_overflow, ph_off + 8, u32::MAX);
        write_u32(&mut ph_overflow, ph_off + 12, 2);
        assert!(LoadedIndex::from_bytes(&ph_overflow).is_err());

        // phonetic_buckets: start + len exceeds phonetic_posting_count
        let mut ph_oob = base.clone();
        write_u32(&mut ph_oob, ph_off + 8, ix.header.phonetic_posting_count);
        write_u32(&mut ph_oob, ph_off + 12, 1);
        assert!(LoadedIndex::from_bytes(&ph_oob).is_err());
    }

    #[test]
    fn rejects_posting_rec_idx_gte_name_count() {
        let base = sample_valid_index();
        let ix = LoadedIndex::from_bytes(&base).unwrap();
        let name_count = ix.header.name_count;
        assert!(ix.header.prefix_posting_count > 0);
        assert!(ix.header.phonetic_posting_count > 0);

        let mut bad_pfx = base.clone();
        write_u32(&mut bad_pfx, ix.header.prefix_postings_off as usize, name_count);
        assert!(LoadedIndex::from_bytes(&bad_pfx).is_err());

        let mut bad_ph = base.clone();
        write_u32(&mut bad_ph, ix.header.phonetic_postings_off as usize, u32::MAX);
        assert!(LoadedIndex::from_bytes(&bad_ph).is_err());
    }

    #[test]
    fn rejects_record_token_span_oob_and_overflow() {
        let base = sample_valid_index();
        let ix = LoadedIndex::from_bytes(&base).unwrap();
        let rec_off = ix.header.records_off as usize;

        // tok_start + tok_count > token_count
        let mut bad_end = base.clone();
        write_u32(&mut bad_end, rec_off + 38, ix.header.token_count);
        write_u16(&mut bad_end, rec_off + 42, 1);
        assert!(LoadedIndex::from_bytes(&bad_end).is_err());

        // tok_start + tok_count overflows u32::MAX
        let mut bad_overflow = base.clone();
        write_u32(&mut bad_overflow, rec_off + 38, u32::MAX);
        write_u16(&mut bad_overflow, rec_off + 42, 1);
        assert!(LoadedIndex::from_bytes(&bad_overflow).is_err());
    }

    #[test]
    fn rejects_string_pool_oob_spans_in_records_and_tokens() {
        let base = sample_valid_index();
        let ix = LoadedIndex::from_bytes(&base).unwrap();
        let rec_off = ix.header.records_off as usize;
        let tok_off = ix.header.tokens_off as usize;
        let pool_len = ix.header.string_pool_len;

        // All 6 NameRecord string span (off_field, len_field) pairs
        for &(off_field, len_field) in &[
            (0usize, 4usize),
            (8, 12),
            (14, 18),
            (20, 24),
            (26, 30),
            (32, 36),
        ] {
            let mut oob = base.clone();
            write_u32(&mut oob, rec_off + off_field, pool_len);
            write_u16(&mut oob, rec_off + len_field, 1);
            assert!(
                LoadedIndex::from_bytes(&oob).is_err(),
                "NameRecord field ({off_field}, {len_field}) OOB must fail"
            );

            let mut overflow = base.clone();
            write_u32(&mut overflow, rec_off + off_field, u32::MAX);
            write_u16(&mut overflow, rec_off + len_field, 2);
            assert!(
                LoadedIndex::from_bytes(&overflow).is_err(),
                "NameRecord field ({off_field}, {len_field}) overflow must fail"
            );
        }

        // TokenRecord string span (off, len) OOB and overflow
        let mut tok_oob = base.clone();
        write_u32(&mut tok_oob, tok_off, pool_len);
        write_u16(&mut tok_oob, tok_off + 4, 1);
        assert!(LoadedIndex::from_bytes(&tok_oob).is_err());

        let mut tok_overflow = base.clone();
        write_u32(&mut tok_overflow, tok_off, u32::MAX);
        write_u16(&mut tok_overflow, tok_off + 4, 1);
        assert!(LoadedIndex::from_bytes(&tok_overflow).is_err());

        // TokenRecord ph_len > 6
        let mut tok_bad_ph = base.clone();
        tok_bad_ph[tok_off + 12] = 7;
        assert!(LoadedIndex::from_bytes(&tok_bad_ph).is_err());
    }

    #[test]
    fn rejects_unsorted_buckets_and_programmatic_oob_does_not_panic() {
        let base = sample_valid_index();
        let ix = LoadedIndex::from_bytes(&base).unwrap();

        if ix.header.prefix_bucket_count >= 2 {
            let pfx_off = ix.header.prefix_buckets_off as usize;
            let mut unsorted = base.clone();
            let b0: Vec<u8> = unsorted[pfx_off..pfx_off + PREFIX_BUCKET_SIZE].to_vec();
            let b1: Vec<u8> =
                unsorted[pfx_off + PREFIX_BUCKET_SIZE..pfx_off + 2 * PREFIX_BUCKET_SIZE].to_vec();
            unsorted[pfx_off..pfx_off + PREFIX_BUCKET_SIZE].copy_from_slice(&b1);
            unsorted[pfx_off + PREFIX_BUCKET_SIZE..pfx_off + 2 * PREFIX_BUCKET_SIZE]
                .copy_from_slice(&b0);
            assert!(LoadedIndex::from_bytes(&unsorted).is_err());
        }

        if ix.header.phonetic_bucket_count >= 2 {
            let ph_off = ix.header.phonetic_buckets_off as usize;
            let mut unsorted = base.clone();
            let b0: Vec<u8> = unsorted[ph_off..ph_off + PHONETIC_BUCKET_SIZE].to_vec();
            let b1: Vec<u8> =
                unsorted[ph_off + PHONETIC_BUCKET_SIZE..ph_off + 2 * PHONETIC_BUCKET_SIZE].to_vec();
            unsorted[ph_off..ph_off + PHONETIC_BUCKET_SIZE].copy_from_slice(&b1);
            unsorted[ph_off + PHONETIC_BUCKET_SIZE..ph_off + 2 * PHONETIC_BUCKET_SIZE]
                .copy_from_slice(&b0);
            assert!(LoadedIndex::from_bytes(&unsorted).is_err());
        }

        // Direct programmatic misuse on valid LoadedIndex must never panic
        assert_eq!(ix.pool_str(u32::MAX, u16::MAX), "");
        assert_eq!(ix.record_uid(u32::MAX), "");
        assert_eq!(ix.record_name(u32::MAX), "");
        assert_eq!(ix.record_norm(u32::MAX), "");
        assert_eq!(ix.record_countries(u32::MAX), "");
        assert_eq!(ix.record_programs(u32::MAX), "");
        assert_eq!(ix.record_primary(u32::MAX), "");
        assert_eq!(ix.record_token_span(u32::MAX), (0, 0));
        assert_eq!(ix.token_at(u32::MAX), ("", [0; 6], 0));
    }
}

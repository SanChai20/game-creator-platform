use std::cell::RefCell;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use sanctions_index::{
    build_index_bin, csl_names, parse_list, screen_one, CslReader, EntryType, ListCode,
    LoadedIndex, MatchLevel, MatchResult, ScreenQuery, ScreeningScratch, HCSX_MAGIC,
};
use serde::{Deserialize, Serialize};

pub struct CachedSanctionsIndex {
    pub bytes: Vec<u8>,
    pub version_hash_u64: u64,
    pub version_hash: String,
    pub entry_count: u32,
    pub name_count: u32,
}

thread_local! {
    static CACHED_INDEX: RefCell<Option<CachedSanctionsIndex>> = const { RefCell::new(None) };
    static SCREEN_SCRATCH: RefCell<ScreeningScratch> = RefCell::new(ScreeningScratch::new());
}

#[inline]
fn wasm_memory_bytes() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::memory_size(0) * 65536
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

#[inline]
fn hex_u64(v: u64) -> String {
    format!("{v:016x}")
}

fn parse_framed(input: &[u8]) -> Result<(&[u8], &[u8]), String> {
    if input.len() < 4 {
        return Err("framed input too short (< 4 bytes)".to_string());
    }
    let header_len = u32::from_le_bytes([input[0], input[1], input[2], input[3]]) as usize;
    let payload_start = 4usize
        .checked_add(header_len)
        .ok_or_else(|| "header length overflow".to_string())?;
    if payload_start > input.len() {
        return Err(format!(
            "header length {header_len} exceeds input length {}",
            input.len()
        ));
    }
    Ok((&input[4..payload_start], &input[payload_start..]))
}

fn encode_binary_response<T: Serialize>(header: &T, payload: &[u8]) -> Result<Vec<u8>, String> {
    let hdr_bytes = serde_json::to_vec(header).map_err(|e| format!("json encode error: {e}"))?;
    let hdr_len = u32::try_from(hdr_bytes.len()).map_err(|_| "header length overflow")?;
    let mut out = Vec::with_capacity(4 + hdr_bytes.len() + payload.len());
    out.extend_from_slice(&hdr_len.to_le_bytes());
    out.extend_from_slice(&hdr_bytes);
    out.extend_from_slice(payload);
    Ok(out)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfacSliceSpec {
    #[serde(default)]
    prim_len: usize,
    #[serde(default)]
    alt_len: usize,
    #[serde(default)]
    add_len: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompileIndexHeader {
    #[serde(default = "default_source")]
    source: String,
    #[serde(default = "default_true")]
    load_into_cache: bool,
    #[serde(default = "default_true")]
    return_binary: bool,
    #[serde(default)]
    sdn: Option<OfacSliceSpec>,
    #[serde(default)]
    cons: Option<OfacSliceSpec>,
}

fn default_source() -> String {
    "csl".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompileCounts {
    sdn: usize,
    cons: usize,
    el: usize,
    dpl: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompileIndexResponseHeader {
    compiled: bool,
    loaded: bool,
    source: String,
    version_hash: String,
    entry_count: u32,
    name_count: u32,
    index_bytes: usize,
    wasm_memory_bytes: usize,
    counts: CompileCounts,
}

/// Compile CSL (or OFAC) CSV into `HCSX` v1 binary index, optionally load into static Wasm cache,
/// and return `[u32_le hdr_len][hdr JSON][index.bin if returnBinary]`.
pub fn handle_compile_index(input: &[u8]) -> Result<Vec<u8>, String> {
    let (hdr_bytes, payload) = parse_framed(input)?;
    let hdr: CompileIndexHeader = if hdr_bytes.is_empty() {
        CompileIndexHeader {
            source: default_source(),
            load_into_cache: true,
            return_binary: true,
            sdn: None,
            cons: None,
        }
    } else {
        serde_json::from_slice(hdr_bytes)
            .map_err(|e| format!("invalid compile-index header json: {e}"))?
    };

    let (entry_count, names, counts) = if hdr.source.eq_ignore_ascii_case("ofac") {
        let mut off = 0usize;
        let mut total_entries = 0usize;
        let mut all_names = Vec::new();
        let mut sdn_n = 0usize;
        let mut cons_n = 0usize;

        let mut read_slice = |len: usize, label: &str| -> Result<&str, String> {
            let end = off
                .checked_add(len)
                .ok_or_else(|| format!("{label} slice overflow"))?;
            if end > payload.len() {
                return Err(format!("{label} slice out of bounds"));
            }
            let s = std::str::from_utf8(&payload[off..end])
                .map_err(|e| format!("{label} invalid utf8: {e}"))?;
            off = end;
            Ok(s)
        };

        if let Some(ref sdn) = hdr.sdn {
            let p = read_slice(sdn.prim_len, "sdn.prim")?;
            let a = read_slice(sdn.alt_len, "sdn.alt")?;
            let d = read_slice(sdn.add_len, "sdn.add")?;
            let (cnt, ns) = parse_list(ListCode::SDN, p, a, d);
            sdn_n = cnt;
            total_entries += cnt;
            all_names.extend(ns);
        }
        if let Some(ref cons) = hdr.cons {
            let p = read_slice(cons.prim_len, "cons.prim")?;
            let a = read_slice(cons.alt_len, "cons.alt")?;
            let d = read_slice(cons.add_len, "cons.add")?;
            let (cnt, ns) = parse_list(ListCode::CONS, p, a, d);
            cons_n = cnt;
            total_entries += cnt;
            all_names.extend(ns);
        }
        (
            total_entries,
            all_names,
            CompileCounts {
                sdn: sdn_n,
                cons: cons_n,
                el: 0,
                dpl: 0,
            },
        )
    } else {
        let csv_text = std::str::from_utf8(payload)
            .map_err(|e| format!("invalid csl csv utf8: {e}"))?;
        let mut reader = CslReader::new();
        reader.push_csv_text_chunked(csv_text, 65536);
        let res = csl_names(&reader.entries);
        (
            reader.entries.len(),
            res.names,
            CompileCounts {
                sdn: res.sdn,
                cons: res.cons,
                el: res.el,
                dpl: res.dpl,
            },
        )
    };

    let index_bin = build_index_bin(entry_count, &names);
    // Release intermediate ListedName vector immediately before encoding response / caching.
    drop(names);
    let ix = LoadedIndex::from_bytes(&index_bin)?;
    let version_hash_u64 = ix.header.version_hash;
    let version_hash = hex_u64(version_hash_u64);
    let entry_count_u32 = ix.header.entry_count;
    let name_count_u32 = ix.header.name_count;
    let index_bytes = index_bin.len();

    if hdr.load_into_cache {
        CACHED_INDEX.with(|cell| {
            *cell.borrow_mut() = Some(CachedSanctionsIndex {
                bytes: index_bin,
                version_hash_u64,
                version_hash: version_hash.clone(),
                entry_count: entry_count_u32,
                name_count: name_count_u32,
            });
        });
        let resp_hdr = CompileIndexResponseHeader {
            compiled: true,
            loaded: true,
            source: hdr.source,
            version_hash,
            entry_count: entry_count_u32,
            name_count: name_count_u32,
            index_bytes,
            wasm_memory_bytes: wasm_memory_bytes(),
            counts,
        };
        if hdr.return_binary {
            return CACHED_INDEX.with(|cell| {
                let guard = cell.borrow();
                let payload = guard.as_ref().map(|c| c.bytes.as_slice()).unwrap_or(&[]);
                encode_binary_response(&resp_hdr, payload)
            });
        }
        return encode_binary_response(&resp_hdr, &[]);
    }

    let resp_hdr = CompileIndexResponseHeader {
        compiled: true,
        loaded: false,
        source: hdr.source,
        version_hash,
        entry_count: entry_count_u32,
        name_count: name_count_u32,
        index_bytes,
        wasm_memory_bytes: wasm_memory_bytes(),
        counts,
    };
    if hdr.return_binary {
        encode_binary_response(&resp_hdr, &index_bin)
    } else {
        encode_binary_response(&resp_hdr, &[])
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoadIndexResponse {
    loaded: bool,
    skipped_reload: bool,
    version_hash: String,
    entry_count: u32,
    name_count: u32,
    index_bytes: usize,
    wasm_memory_bytes: usize,
}

/// Load `HCSX` v1 binary index into Wasm static cache (`RefCell<Option<CachedSanctionsIndex>>`),
/// or query cache status when `input` is empty. Skips replacing when `version_hash` matches cached.
pub fn handle_load_index(input: &[u8]) -> Result<Vec<u8>, String> {
    if input.is_empty() {
        let resp = CACHED_INDEX.with(|cell| {
            let guard = cell.borrow();
            match guard.as_ref() {
                Some(c) => LoadIndexResponse {
                    loaded: true,
                    skipped_reload: true,
                    version_hash: c.version_hash.clone(),
                    entry_count: c.entry_count,
                    name_count: c.name_count,
                    index_bytes: c.bytes.len(),
                    wasm_memory_bytes: wasm_memory_bytes(),
                },
                None => LoadIndexResponse {
                    loaded: false,
                    skipped_reload: false,
                    version_hash: String::new(),
                    entry_count: 0,
                    name_count: 0,
                    index_bytes: 0,
                    wasm_memory_bytes: wasm_memory_bytes(),
                },
            }
        });
        return serde_json::to_vec(&resp).map_err(|e| format!("json encode error: {e}"));
    }

    let ix = LoadedIndex::from_bytes(input)?;
    let vhash_u64 = ix.header.version_hash;
    let entry_count = ix.header.entry_count;
    let name_count = ix.header.name_count;
    let index_bytes = input.len();

    let resp = CACHED_INDEX.with(|cell| {
        let mut guard = cell.borrow_mut();
        if let Some(existing) = guard.as_ref() {
            if existing.version_hash_u64 == vhash_u64 && existing.bytes.len() == index_bytes {
                return LoadIndexResponse {
                    loaded: true,
                    skipped_reload: true,
                    version_hash: existing.version_hash.clone(),
                    entry_count: existing.entry_count,
                    name_count: existing.name_count,
                    index_bytes: existing.bytes.len(),
                    wasm_memory_bytes: wasm_memory_bytes(),
                };
            }
        }
        let vhash_hex = hex_u64(vhash_u64);
        *guard = Some(CachedSanctionsIndex {
            bytes: input.to_vec(),
            version_hash_u64: vhash_u64,
            version_hash: vhash_hex.clone(),
            entry_count,
            name_count,
        });
        LoadIndexResponse {
            loaded: true,
            skipped_reload: false,
            version_hash: vhash_hex,
            entry_count,
            name_count,
            index_bytes,
            wasm_memory_bytes: wasm_memory_bytes(),
        }
    });

    serde_json::to_vec(&resp).map_err(|e| format!("json encode error: {e}"))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScreenCreatorInput {
    id: String,
    #[serde(default)]
    names: Vec<String>,
    #[serde(default)]
    countries: Vec<String>,
    #[serde(default = "default_etype")]
    etype: EntryType,
}

fn default_etype() -> EntryType {
    EntryType::Individual
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScreenBatchRequest {
    creators: Vec<ScreenCreatorInput>,
    #[serde(default = "default_true")]
    expand_non_latin: bool,
    #[serde(default)]
    index_b64: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenCreatorResult {
    id: String,
    matches: Vec<MatchResult>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenBatchResponse {
    version_hash: String,
    entry_count: u32,
    name_count: u32,
    screened_count: usize,
    hit_creators: usize,
    review_creators: usize,
    logged_only_creators: usize,
    total_matches: usize,
    wasm_memory_bytes: usize,
    results: Vec<ScreenCreatorResult>,
}

fn run_batch_against_index(
    ix: &LoadedIndex<'_>,
    vhash_hex: String,
    req: &ScreenBatchRequest,
) -> Result<Vec<u8>, String> {
    let mut results = Vec::with_capacity(req.creators.len());
    let mut hit_creators = 0usize;
    let mut review_creators = 0usize;
    let mut logged_only_creators = 0usize;
    let mut total_matches = 0usize;

    SCREEN_SCRATCH.with(|s| {
        let mut scratch = s.borrow_mut();
        for c in &req.creators {
            let q = ScreenQuery {
                names: &c.names,
                countries: &c.countries,
                etype: c.etype,
                expand_non_latin: req.expand_non_latin,
            };
            let matches = screen_one(ix, &q, &mut scratch);
            if !matches.is_empty() {
                hit_creators += 1;
                total_matches += matches.len();
                let has_review = matches.iter().any(|m| m.level == MatchLevel::Review);
                if has_review {
                    review_creators += 1;
                } else {
                    logged_only_creators += 1;
                }
            }
            results.push(ScreenCreatorResult {
                id: c.id.clone(),
                matches,
            });
        }
    });

    let resp = ScreenBatchResponse {
        version_hash: vhash_hex,
        entry_count: ix.header.entry_count,
        name_count: ix.header.name_count,
        screened_count: req.creators.len(),
        hit_creators,
        review_creators,
        logged_only_creators,
        total_matches,
        wasm_memory_bytes: wasm_memory_bytes(),
        results,
    };
    serde_json::to_vec(&resp).map_err(|e| format!("json encode error: {e}"))
}

/// Zero-alloc batch screening against cached `index.bin`, or optional inline `index_bin`
/// (either framed `[u32_le hdrLen][json][HCSX bytes]` or `indexB64` in JSON).
pub fn handle_screen_batch(input: &[u8]) -> Result<Vec<u8>, String> {
    let (req_json_bytes, inline_bytes): (&[u8], &[u8]) = if input.first() == Some(&b'{') {
        (input, &[])
    } else {
        parse_framed(input)?
    };

    let req: ScreenBatchRequest = serde_json::from_slice(req_json_bytes)
        .map_err(|e| format!("invalid screen-batch json: {e}"))?;

    let decoded_b64: Vec<u8> = if inline_bytes.is_empty() {
        if let Some(ref b64) = req.index_b64 {
            B64.decode(b64.as_bytes())
                .map_err(|e| format!("invalid indexB64: {e}"))?
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    let inline_slice = if !inline_bytes.is_empty() {
        inline_bytes
    } else {
        decoded_b64.as_slice()
    };

    if !inline_slice.is_empty() {
        if inline_slice.len() < 4 || &inline_slice[..4] != HCSX_MAGIC {
            return Err("inline index_bin does not start with HCSX magic".to_string());
        }
        let ix = LoadedIndex::from_bytes(inline_slice)?;
        let vhash_u64 = ix.header.version_hash;
        let vhash_hex = hex_u64(vhash_u64);
        let entry_count = ix.header.entry_count;
        let name_count = ix.header.name_count;

        // Populate cache if empty or version changed
        CACHED_INDEX.with(|cell| {
            let mut guard = cell.borrow_mut();
            let needs_update = match guard.as_ref() {
                Some(existing) => existing.version_hash_u64 != vhash_u64,
                None => true,
            };
            if needs_update {
                *guard = Some(CachedSanctionsIndex {
                    bytes: inline_slice.to_vec(),
                    version_hash_u64: vhash_u64,
                    version_hash: vhash_hex.clone(),
                    entry_count,
                    name_count,
                });
            }
        });

        return run_batch_against_index(&ix, vhash_hex, &req);
    }

    CACHED_INDEX.with(|cell| {
        let guard = cell.borrow();
        let cached = guard
            .as_ref()
            .ok_or_else(|| "sanctions index not loaded in wasm cache".to_string())?;
        let ix = LoadedIndex::from_bytes(&cached.bytes)?;
        run_batch_against_index(&ix, cached.version_hash.clone(), &req)
    })
}

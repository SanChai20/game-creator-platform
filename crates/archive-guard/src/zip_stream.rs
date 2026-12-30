use crate::asset_path::{clean_asset_path, is_skip_path};
use crate::hash::Sha256Hasher;
use crate::inflate::{InflateKind, StreamInflate};
use crate::magic::{non_web_tail, non_web_upload, TailRing, UPLOAD_HEAD};
use crc32fast::Hasher as Crc32;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};

pub const MAX_CD_SIZE: u64 = 64 * 1024 * 1024;
pub const METHOD_STORE: u16 = 0;
pub const METHOD_DEFLATE: u16 = 8;

const EOCD_SIG: u32 = 0x0605_4b50;
const ZIP64_EOCD_LOC_SIG: u32 = 0x0706_4b50;
const ZIP64_EOCD_SIG: u32 = 0x0606_4b50;
const CD_ENTRY_SIG: u32 = 0x0201_4b50;
const LOCAL_HDR_SIG: u32 = 0x0403_4b50;

#[rustfmt::skip]
const CP437_HIGH: [char; 128] = [
    '\u{00C7}', '\u{00FC}', '\u{00E9}', '\u{00E2}', '\u{00E4}', '\u{00E0}', '\u{00E5}', '\u{00E7}',
    '\u{00EA}', '\u{00EB}', '\u{00E8}', '\u{00EF}', '\u{00EE}', '\u{00EC}', '\u{00C4}', '\u{00C5}',
    '\u{00C9}', '\u{00E6}', '\u{00C6}', '\u{00F4}', '\u{00F6}', '\u{00F2}', '\u{00FB}', '\u{00F9}',
    '\u{00FF}', '\u{00D6}', '\u{00DC}', '\u{00A2}', '\u{00A3}', '\u{00A5}', '\u{20A7}', '\u{0192}',
    '\u{00E1}', '\u{00ED}', '\u{00F3}', '\u{00FA}', '\u{00F1}', '\u{00D1}', '\u{00AA}', '\u{00BA}',
    '\u{00BF}', '\u{2310}', '\u{00AC}', '\u{00BD}', '\u{00BC}', '\u{00A1}', '\u{00AB}', '\u{00BB}',
    '\u{2591}', '\u{2592}', '\u{2593}', '\u{2502}', '\u{2524}', '\u{2561}', '\u{2562}', '\u{2556}',
    '\u{2555}', '\u{2563}', '\u{2551}', '\u{2557}', '\u{255D}', '\u{255C}', '\u{255B}', '\u{2510}',
    '\u{2514}', '\u{2534}', '\u{252C}', '\u{251C}', '\u{2500}', '\u{253C}', '\u{255E}', '\u{255F}',
    '\u{255A}', '\u{2554}', '\u{2569}', '\u{2566}', '\u{2560}', '\u{2550}', '\u{256C}', '\u{2567}',
    '\u{2568}', '\u{2564}', '\u{2565}', '\u{2559}', '\u{2558}', '\u{2552}', '\u{2553}', '\u{256B}',
    '\u{256A}', '\u{2518}', '\u{250C}', '\u{2588}', '\u{2584}', '\u{258C}', '\u{2590}', '\u{2580}',
    '\u{03B1}', '\u{00DF}', '\u{0393}', '\u{03C0}', '\u{03A3}', '\u{03C3}', '\u{00B5}', '\u{03C4}',
    '\u{03A6}', '\u{0398}', '\u{03A9}', '\u{03B4}', '\u{221E}', '\u{03C6}', '\u{03B5}', '\u{2229}',
    '\u{2261}', '\u{00B1}', '\u{2265}', '\u{2264}', '\u{2320}', '\u{2321}', '\u{00F7}', '\u{2248}',
    '\u{00B0}', '\u{2219}', '\u{00B7}', '\u{221A}', '\u{207F}', '\u{00B2}', '\u{25A0}', '\u{00A0}',
];

#[inline]
fn u16_le(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}

#[inline]
fn u32_le(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

#[inline]
fn u64_le(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        b[off],
        b[off + 1],
        b[off + 2],
        b[off + 3],
        b[off + 4],
        b[off + 5],
        b[off + 6],
        b[off + 7],
    ])
}

fn decode_zip_name(bytes: &[u8], flags: u16) -> String {
    if (flags & 0x0800) != 0 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        if b < 0x80 {
            out.push(b as char);
        } else {
            out.push(CP437_HIGH[(b - 0x80) as usize]);
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EocdInfo {
    pub cd_offset: u64,
    pub cd_size: u64,
    pub total_entries: u64,
    pub is_zip64: bool,
    pub eocd_offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "status")]
pub enum EocdLookup {
    #[serde(rename = "ready")]
    Ready(EocdInfo),
    #[serde(rename = "need_zip64")]
    NeedZip64Eocd { zip64_eocd_offset: u64 },
}

pub fn parse_zip64_eocd(slice: &[u8], file_size: u64, eocd_offset: u64) -> Result<EocdInfo, String> {
    if slice.len() < 56 || u32_le(slice, 0) != ZIP64_EOCD_SIG {
        return Err("invalid ZIP64 end of central directory".to_string());
    }
    let disk_num = u32_le(slice, 16);
    let cd_disk = u32_le(slice, 20);
    if disk_num != 0 || cd_disk != 0 {
        return Err("multi-disk zip archives are not supported".to_string());
    }
    let total_entries = u64_le(slice, 32);
    let cd_size = u64_le(slice, 40);
    let cd_offset = u64_le(slice, 48);
    if cd_size > MAX_CD_SIZE {
        return Err(format!("zip central directory exceeds {MAX_CD_SIZE} byte cap"));
    }
    if cd_offset.saturating_add(cd_size) > file_size {
        return Err("zip64 central directory extends past end of file".to_string());
    }
    Ok(EocdInfo {
        cd_offset,
        cd_size,
        total_entries,
        is_zip64: true,
        eocd_offset,
    })
}

fn find_eocd_with_offset(tail: &[u8], file_size: u64) -> Result<(EocdLookup, u64), String> {
    if tail.len() < 22 || file_size < 22 {
        return Err("not a valid zip file (too small)".to_string());
    }
    let tail_len =
        u64::try_from(tail.len()).map_err(|_| "zip tail length overflow".to_string())?;
    let tail_start = file_size
        .checked_sub(tail_len)
        .ok_or_else(|| "zip tail length exceeds file size".to_string())?;
    let mut found_pos: Option<usize> = None;
    let max_pos = tail.len() - 22;
    for pos in (0..=max_pos).rev() {
        if u32_le(tail, pos) == EOCD_SIG {
            let comment_len = u16_le(tail, pos + 20) as usize;
            if pos
                .checked_add(22)
                .and_then(|v| v.checked_add(comment_len))
                == Some(tail.len())
            {
                found_pos = Some(pos);
                break;
            }
        }
    }
    let pos = found_pos.ok_or_else(|| "invalid zip: end of central directory not found".to_string())?;
    let eocd_offset = tail_start + pos as u64;
    let disk_num = u16_le(tail, pos + 4);
    let cd_disk = u16_le(tail, pos + 6);
    if disk_num != 0 || cd_disk != 0 {
        return Err("multi-disk zip archives are not supported".to_string());
    }
    let total_entries16 = u16_le(tail, pos + 10);
    let cd_size32 = u32_le(tail, pos + 12);
    let cd_offset32 = u32_le(tail, pos + 16);

    if total_entries16 == 0xFFFF || cd_size32 == 0xFFFF_FFFF || cd_offset32 == 0xFFFF_FFFF {
        if pos < 20 {
            return Err("invalid zip64: locator missing before EOCD".to_string());
        }
        let loc_pos = pos - 20;
        if u32_le(tail, loc_pos) != ZIP64_EOCD_LOC_SIG {
            return Err("invalid zip64: end of central directory locator signature mismatch".to_string());
        }
        let zip64_eocd_offset = u64_le(tail, loc_pos + 8);
        if let Some(delta) = zip64_eocd_offset.checked_sub(tail_start) {
            if let Ok(rel) = usize::try_from(delta) {
                if let Some(end) = rel.checked_add(56) {
                    if end <= tail.len() {
                        return Ok((
                            EocdLookup::Ready(parse_zip64_eocd(
                                &tail[rel..],
                                file_size,
                                eocd_offset,
                            )?),
                            eocd_offset,
                        ));
                    }
                }
            }
        }
        return Ok((
            EocdLookup::NeedZip64Eocd { zip64_eocd_offset },
            eocd_offset,
        ));
    }

    let cd_size = cd_size32 as u64;
    let cd_offset = cd_offset32 as u64;
    if cd_size > MAX_CD_SIZE {
        return Err(format!("zip central directory exceeds {MAX_CD_SIZE} byte cap"));
    }
    if cd_offset.saturating_add(cd_size) > eocd_offset {
        return Err("zip central directory extends past EOCD".to_string());
    }
    Ok((
        EocdLookup::Ready(EocdInfo {
            cd_offset,
            cd_size,
            total_entries: total_entries16 as u64,
            is_zip64: false,
            eocd_offset,
        }),
        eocd_offset,
    ))
}

pub fn find_eocd(tail: &[u8], file_size: u64) -> Result<EocdLookup, String> {
    find_eocd_with_offset(tail, file_size).map(|(lookup, _)| lookup)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalHeaderInfo {
    pub method: u16,
    pub flags: u16,
    pub crc32: u32,
    pub compressed_size: u64,
    pub original_size: u64,
    pub data_offset_rel: u64,
}

pub fn parse_local_header(hdr: &[u8]) -> Result<LocalHeaderInfo, String> {
    if hdr.len() < 30 || u32_le(hdr, 0) != LOCAL_HDR_SIG {
        return Err("invalid zip local file header".to_string());
    }
    let flags = u16_le(hdr, 6);
    let method = u16_le(hdr, 8);
    let crc32 = u32_le(hdr, 14);
    let compressed_size = u32_le(hdr, 18) as u64;
    let original_size = u32_le(hdr, 22) as u64;
    let name_len = u16_le(hdr, 26) as u64;
    let extra_len = u16_le(hdr, 28) as u64;
    Ok(LocalHeaderInfo {
        method,
        flags,
        crc32,
        compressed_size,
        original_size,
        data_offset_rel: 30 + name_len + extra_len,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ZipEntryMeta {
    pub raw_name: String,
    pub clean_path: Option<String>,
    pub compressed_size: u64,
    pub original_size: u64,
    pub method: u16,
    pub crc32: u32,
    pub local_header_offset: u64,
    pub data_offset: Option<u64>,
    pub is_dir: bool,
    pub skipped: bool,
}

pub fn parse_central_directory(
    cd: &[u8],
    expected_entries: Option<u64>,
    file_size: u64,
) -> Result<Vec<ZipEntryMeta>, String> {
    let mut entries = Vec::new();
    let mut off = 0usize;
    while off < cd.len() {
        if off + 46 > cd.len() {
            return Err("truncated zip central directory entry".to_string());
        }
        if u32_le(cd, off) != CD_ENTRY_SIG {
            return Err("invalid zip central directory entry signature".to_string());
        }
        let flags = u16_le(cd, off + 8);
        let method = u16_le(cd, off + 10);
        let crc32 = u32_le(cd, off + 16);
        let comp32 = u32_le(cd, off + 20);
        let orig32 = u32_le(cd, off + 24);
        let name_len = u16_le(cd, off + 28) as usize;
        let extra_len = u16_le(cd, off + 30) as usize;
        let comment_len = u16_le(cd, off + 32) as usize;
        let local_off32 = u32_le(cd, off + 42);

        let total_rec = 46usize
            .checked_add(name_len)
            .and_then(|v| v.checked_add(extra_len))
            .and_then(|v| v.checked_add(comment_len))
            .ok_or_else(|| "zip central directory length overflow".to_string())?;
        if off + total_rec > cd.len() {
            return Err("truncated zip central directory record".to_string());
        }

        let name_bytes = &cd[off + 46..off + 46 + name_len];
        let raw_name = decode_zip_name(name_bytes, flags);
        let extra = &cd[off + 46 + name_len..off + 46 + name_len + extra_len];

        let mut original_size = orig32 as u64;
        let mut compressed_size = comp32 as u64;
        let mut local_header_offset = local_off32 as u64;

        if orig32 == 0xFFFF_FFFF || comp32 == 0xFFFF_FFFF || local_off32 == 0xFFFF_FFFF {
            let mut epos = 0usize;
            while epos + 4 <= extra.len() {
                let id = u16_le(extra, epos);
                let sz = u16_le(extra, epos + 2) as usize;
                epos += 4;
                if epos + sz > extra.len() {
                    break;
                }
                if id == 0x0001 {
                    let mut p = epos;
                    if orig32 == 0xFFFF_FFFF && p + 8 <= epos + sz {
                        original_size = u64_le(extra, p);
                        p += 8;
                    }
                    if comp32 == 0xFFFF_FFFF && p + 8 <= epos + sz {
                        compressed_size = u64_le(extra, p);
                        p += 8;
                    }
                    if local_off32 == 0xFFFF_FFFF && p + 8 <= epos + sz {
                        local_header_offset = u64_le(extra, p);
                    }
                    break;
                }
                epos += sz;
            }
        }

        if local_header_offset >= file_size || compressed_size > file_size {
            return Err(format!("zip entry '{raw_name}' points outside archive"));
        }

        let is_dir = raw_name.ends_with('/');
        entries.push(ZipEntryMeta {
            raw_name,
            clean_path: None,
            compressed_size,
            original_size,
            method,
            crc32,
            local_header_offset,
            data_offset: None,
            is_dir,
            skipped: is_dir,
        });
        off += total_rec;
    }

    if let Some(exp) = expected_entries {
        if entries.len() as u64 != exp {
            return Err(format!(
                "zip central directory entry count {} does not match EOCD {exp}",
                entries.len()
            ));
        }
    }
    Ok(entries)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanZipResult {
    pub target: HashMap<String, String>,
    pub skipped: Vec<String>,
    pub conflicts: Vec<String>,
}

/// Exact parity with `src/mcp/tools.ts:planZip`.
pub fn plan_zip(names: &[String]) -> PlanZipResult {
    let filtered: Vec<&str> = names
        .iter()
        .map(|s| s.as_str())
        .filter(|n| !n.ends_with('/') && !n.starts_with("__MACOSX/"))
        .collect();

    let mut tops = HashSet::new();
    for n in &filtered {
        let top = n.split('/').next().unwrap_or("");
        tops.insert(top);
    }
    let has_root_index = filtered.iter().any(|n| *n == "index.html");
    let all_nested = filtered.iter().all(|n| n.contains('/'));
    let strip = if tops.len() == 1 && all_nested && !has_root_index {
        let first = tops.into_iter().next().unwrap_or("");
        format!("{first}/")
    } else {
        String::new()
    };

    let mut target = HashMap::new();
    let mut skipped = Vec::new();
    let mut seen: HashMap<String, &str> = HashMap::new();
    let mut conflicts = BTreeSet::new();

    for n in filtered {
        let rel = if !strip.is_empty() && n.starts_with(&strip) {
            &n[strip.len()..]
        } else {
            n
        };
        let Some(path) = clean_asset_path(rel) else {
            skipped.push(n.to_string());
            continue;
        };
        if seen.contains_key(&path) {
            conflicts.insert(path);
            continue;
        }
        seen.insert(path.clone(), n);
        target.insert(n.to_string(), path);
    }

    PlanZipResult {
        target,
        skipped,
        conflicts: conflicts.into_iter().collect(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ZipInspectResult {
    pub entries: Vec<ZipEntryMeta>,
    pub dupes: Vec<String>,
    pub conflicts: Vec<String>,
    pub skipped: Vec<String>,
    pub browser_total_bytes: u64,
    pub server_total_bytes: u64,
    pub too_large: bool,
}

pub fn inspect_zip_cd(
    cd: &[u8],
    expected_entries: Option<u64>,
    file_size: u64,
    max_bytes: Option<u64>,
) -> Result<ZipInspectResult, String> {
    let mut entries = parse_central_directory(cd, expected_entries, file_size)?;

    // Z1: detect duplicate raw names across all CD entries (before filtering)
    let mut raw_seen = HashSet::new();
    let mut dupes = BTreeSet::new();
    for e in &entries {
        if !raw_seen.insert(e.raw_name.clone()) {
            dupes.insert(e.raw_name.clone());
        }
    }

    let raw_names: Vec<String> = entries.iter().map(|e| e.raw_name.clone()).collect();
    let plan = plan_zip(&raw_names);

    let mut browser_total_bytes = 0u64;
    let mut server_total_bytes = 0u64;
    for e in &mut entries {
        if let Some(clean) = plan.target.get(&e.raw_name) {
            e.clean_path = Some(clean.clone());
            e.skipped = false;
            server_total_bytes = server_total_bytes.saturating_add(e.original_size);
        } else {
            e.skipped = true;
        }
        if !e.is_dir && !is_skip_path(&e.raw_name) {
            browser_total_bytes = browser_total_bytes.saturating_add(e.original_size);
        }
    }

    let too_large = max_bytes.is_some_and(|m| browser_total_bytes > m);

    Ok(ZipInspectResult {
        entries,
        dupes: dupes.into_iter().collect(),
        conflicts: plan.conflicts,
        skipped: plan.skipped,
        browser_total_bytes,
        server_total_bytes,
        too_large,
    })
}

/// Inspects an in-memory ZIP buffer, resolving `data_offset` for each entry from its local header.
pub fn inspect_zip(zip: &[u8], max_bytes: Option<u64>) -> Result<ZipInspectResult, String> {
    let file_size = zip.len() as u64;
    let tail_len = zip.len().min(65_558);
    let tail = &zip[zip.len() - tail_len..];
    let (lookup, eocd_offset) = find_eocd_with_offset(tail, file_size)?;
    let eocd = match lookup {
        EocdLookup::Ready(info) => info,
        EocdLookup::NeedZip64Eocd { zip64_eocd_offset } => {
            let off = usize::try_from(zip64_eocd_offset)
                .map_err(|_| "zip64 EOCD offset overflow".to_string())?;
            let end = off
                .checked_add(56)
                .ok_or_else(|| "zip64 EOCD offset overflow".to_string())?;
            if end > zip.len() {
                return Err("zip64 EOCD outside archive".to_string());
            }
            parse_zip64_eocd(&zip[off..], file_size, eocd_offset)?
        }
    };

    let cd_start = usize::try_from(eocd.cd_offset).map_err(|_| "cd_offset overflow")?;
    let cd_end = cd_start
        .checked_add(usize::try_from(eocd.cd_size).map_err(|_| "cd_size overflow")?)
        .ok_or_else(|| "cd range overflow".to_string())?;
    if cd_end > zip.len() {
        return Err("central directory out of bounds".to_string());
    }

    let mut res = inspect_zip_cd(
        &zip[cd_start..cd_end],
        Some(eocd.total_entries),
        file_size,
        max_bytes,
    )?;

    for e in &mut res.entries {
        if e.is_dir {
            continue;
        }
        let lh_off = usize::try_from(e.local_header_offset)
            .map_err(|_| "local header offset overflow".to_string())?;
        let lh_end = lh_off
            .checked_add(30)
            .ok_or_else(|| "local header offset overflow".to_string())?;
        if lh_end > zip.len() {
            return Err(format!("truncated local header for '{}'", e.raw_name));
        }
        let lh = parse_local_header(&zip[lh_off..])?;
        let data_off = e
            .local_header_offset
            .checked_add(lh.data_offset_rel)
            .ok_or_else(|| "data_offset overflow".to_string())?;
        if data_off.saturating_add(e.compressed_size) > file_size {
            return Err(format!("compressed data for '{}' extends past EOF", e.raw_name));
        }
        e.data_offset = Some(data_off);
    }

    Ok(res)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EntryStreamResult {
    pub sha: String,
    pub size: u64,
    pub crc32: u32,
    pub ok: bool,
    pub reason: Option<String>,
}

/// Streaming per-entry validator (and optional byte emitter) keeping fixed `< 512 KB` RAM.
pub struct EntryStream {
    method: u16,
    expected_size: u64,
    expected_crc32: u32,
    check_non_web: bool,
    path: String,
    inflater: Option<StreamInflate>,
    crc: Crc32,
    sha: Sha256Hasher,
    got_size: u64,
    head: Vec<u8>,
    head_checked: bool,
    tail: TailRing,
    rejected_reason: Option<String>,
}

impl EntryStream {
    pub fn new(
        method: u16,
        expected_size: u64,
        expected_crc32: u32,
        check_non_web: bool,
        path: String,
    ) -> Result<Self, String> {
        let inflater = match method {
            METHOD_STORE => None,
            METHOD_DEFLATE => Some(StreamInflate::with_options(
                InflateKind::RawDeflate,
                Some(expected_size.saturating_add(1)),
                true,
            )),
            other => {
                return Err(format!("unsupported zip compression method {other}"));
            }
        };
        Ok(Self {
            method,
            expected_size,
            expected_crc32,
            check_non_web,
            path,
            inflater,
            crc: Crc32::new(),
            sha: Sha256Hasher::new(),
            got_size: 0,
            head: Vec::new(),
            head_checked: false,
            tail: TailRing::new(),
            rejected_reason: None,
        })
    }

    fn on_plain(
        got_size: &mut u64,
        expected_size: u64,
        crc: &mut Crc32,
        sha: &mut Sha256Hasher,
        check_non_web: bool,
        path: &str,
        head: &mut Vec<u8>,
        head_checked: &mut bool,
        tail: &mut TailRing,
        rejected_reason: &mut Option<String>,
        plain: &[u8],
    ) -> Result<(), String> {
        if plain.is_empty() {
            return Ok(());
        }
        *got_size = got_size.saturating_add(plain.len() as u64);
        if *got_size > expected_size {
            return Err(format!(
                "{path} unpacks to more than the {expected_size} bytes the zip states"
            ));
        }
        crc.update(plain);
        sha.update(plain);
        if check_non_web && rejected_reason.is_none() {
            if !*head_checked && head.len() < UPLOAD_HEAD {
                let take = plain.len().min(UPLOAD_HEAD - head.len());
                head.extend_from_slice(&plain[..take]);
                if head.len() >= UPLOAD_HEAD {
                    *head_checked = true;
                    if let Some(reason) = non_web_upload(head, path, false) {
                        *rejected_reason = Some(reason);
                    }
                }
            }
            tail.update(plain);
        }
        Ok(())
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), String> {
        if chunk.is_empty() {
            return Ok(());
        }
        if let Some(reason) = &self.rejected_reason {
            return Err(reason.clone());
        }
        let got_size = &mut self.got_size;
        let expected_size = self.expected_size;
        let crc = &mut self.crc;
        let sha = &mut self.sha;
        let check_non_web = self.check_non_web;
        let path = &self.path;
        let head = &mut self.head;
        let head_checked = &mut self.head_checked;
        let tail = &mut self.tail;
        let rejected_reason = &mut self.rejected_reason;

        match &mut self.inflater {
            None => Self::on_plain(
                got_size,
                expected_size,
                crc,
                sha,
                check_non_web,
                path,
                head,
                head_checked,
                tail,
                rejected_reason,
                chunk,
            )?,
            Some(inf) => {
                inf.push(chunk, &mut |plain| {
                    Self::on_plain(
                        got_size,
                        expected_size,
                        crc,
                        sha,
                        check_non_web,
                        path,
                        head,
                        head_checked,
                        tail,
                        rejected_reason,
                        plain,
                    )
                })?;
            }
        }
        if let Some(reason) = &self.rejected_reason {
            return Err(reason.clone());
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<EntryStreamResult, String> {
        let got_size = &mut self.got_size;
        let expected_size = self.expected_size;
        let crc = &mut self.crc;
        let sha = &mut self.sha;
        let check_non_web = self.check_non_web;
        let path = &self.path;
        let head = &mut self.head;
        let head_checked = &mut self.head_checked;
        let tail = &mut self.tail;
        let rejected_reason = &mut self.rejected_reason;

        if let Some(mut inf) = self.inflater.take() {
            inf.finish(&mut |plain| {
                Self::on_plain(
                    got_size,
                    expected_size,
                    crc,
                    sha,
                    check_non_web,
                    path,
                    head,
                    head_checked,
                    tail,
                    rejected_reason,
                    plain,
                )
            })?;
        }

        if self.got_size != self.expected_size {
            return Err(format!(
                "{} unpacks to {} bytes, not the {} bytes the zip states",
                self.path, self.got_size, self.expected_size
            ));
        }

        let actual_crc = self.crc.finalize();
        if actual_crc != self.expected_crc32 {
            return Err(format!(
                "{}: zip CRC32 mismatch (got {actual_crc:#010x}, expected {:#010x})",
                self.path, self.expected_crc32
            ));
        }

        if self.check_non_web && self.rejected_reason.is_none() {
            if !self.head_checked {
                self.head_checked = true;
                let whole = self.got_size < UPLOAD_HEAD as u64;
                if let Some(reason) = non_web_upload(&self.head, &self.path, whole) {
                    self.rejected_reason = Some(reason);
                }
            }
            if self.rejected_reason.is_none() {
                if let Some(tail_reason) = non_web_tail(self.tail.as_slice()) {
                    self.rejected_reason = Some(tail_reason.to_string());
                }
            }
        }

        let ok = self.rejected_reason.is_none();
        Ok(EntryStreamResult {
            sha: self.sha.finalize_hex(),
            size: self.got_size,
            crc32: actual_crc,
            ok,
            reason: self.rejected_reason,
        })
    }

    pub fn method(&self) -> u16 {
        self.method
    }
}

/// Streaming single-entry extractor to memory (used by server `/v1/m2/zip-extract` for bounded batch sizes).
pub fn extract_entry_bytes(
    compressed: &[u8],
    method: u16,
    expected_size: u64,
    expected_crc32: u32,
) -> Result<Vec<u8>, String> {
    if expected_size > 512 * 1024 * 1024 {
        return Err("entry size exceeds 512 MB single-buffer extract cap".to_string());
    }
    let out = match method {
        METHOD_STORE => {
            if compressed.len() as u64 != expected_size {
                return Err(format!(
                    "entry unpacks to {} bytes, not the {expected_size} bytes the zip states",
                    compressed.len()
                ));
            }
            compressed.to_vec()
        }
        METHOD_DEFLATE => {
            let mut out = Vec::with_capacity((expected_size as usize).min(4 * 1024 * 1024));
            let mut inf = StreamInflate::with_options(
                InflateKind::RawDeflate,
                Some(expected_size.saturating_add(1)),
                true,
            );
            for chunk in compressed.chunks(16_384) {
                let stopped = inf.push(chunk, &mut |plain| {
                    if (out.len() as u64).saturating_add(plain.len() as u64) > expected_size {
                        return Err(format!(
                            "entry unpacks to more than the {expected_size} bytes the zip states"
                        ));
                    }
                    out.extend_from_slice(plain);
                    Ok(())
                })?;
                if stopped && inf.is_ended() {
                    break;
                }
            }
            if !inf.is_ended() {
                inf.finish(&mut |plain| {
                    if (out.len() as u64).saturating_add(plain.len() as u64) > expected_size {
                        return Err(format!(
                            "entry unpacks to more than the {expected_size} bytes the zip states"
                        ));
                    }
                    out.extend_from_slice(plain);
                    Ok(())
                })?;
            }
            if out.len() as u64 != expected_size {
                return Err(format!(
                    "entry unpacks to {} bytes, not the {expected_size} bytes the zip states",
                    out.len()
                ));
            }
            out
        }
        other => return Err(format!("unsupported zip compression method {other}")),
    };

    let mut crc = Crc32::new();
    crc.update(&out);
    let actual_crc = crc.finalize();
    if actual_crc != expected_crc32 {
        return Err(format!(
            "zip CRC32 mismatch (got {actual_crc:#010x}, expected {expected_crc32:#010x})"
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_eocd_rejects_tail_longer_than_file_size() {
        let tail = vec![0u8; 64];
        let err = find_eocd(&tail, 22).unwrap_err();
        assert!(
            err.contains("exceeds file size"),
            "expected clean error without underflow, got: {err}"
        );
    }

    #[test]
    fn find_eocd_never_truncates_forged_zip64_offset_above_u32() {
        // Place a valid-looking ZIP64 EOCD at tail[0..56]: if `(zip64_eocd_offset - tail_start) as usize`
        // ever truncated `1u64 << 32` to `0` on 32-bit targets (wasm32), find_eocd would mistakenly
        // parse tail[0..56] and return EocdLookup::Ready instead of NeedZip64Eocd.
        let mut tail = vec![0u8; 128];
        // Fake ZIP64 EOCD at offset 0 of tail
        tail[0..4].copy_from_slice(&ZIP64_EOCD_SIG.to_le_bytes());
        tail[4..12].copy_from_slice(&44u64.to_le_bytes()); // size of remaining record
        tail[32..40].copy_from_slice(&0u64.to_le_bytes()); // total_entries = 0
        tail[40..48].copy_from_slice(&0u64.to_le_bytes()); // cd_size = 0
        tail[48..56].copy_from_slice(&0u64.to_le_bytes()); // cd_offset = 0

        let file_size = 1024u64;
        let tail_start = file_size - tail.len() as u64;
        let forged_offset = tail_start + (1u64 << 32);

        let eocd_pos = tail.len() - 22;
        let loc_pos = eocd_pos - 20;
        tail[loc_pos..loc_pos + 4].copy_from_slice(&ZIP64_EOCD_LOC_SIG.to_le_bytes());
        tail[loc_pos + 8..loc_pos + 16].copy_from_slice(&forged_offset.to_le_bytes());
        tail[loc_pos + 16..loc_pos + 20].copy_from_slice(&1u32.to_le_bytes());

        tail[eocd_pos..eocd_pos + 4].copy_from_slice(&EOCD_SIG.to_le_bytes());
        tail[eocd_pos + 10..eocd_pos + 12].copy_from_slice(&0xFFFFu16.to_le_bytes());
        tail[eocd_pos + 12..eocd_pos + 16].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        tail[eocd_pos + 16..eocd_pos + 20].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());

        let res = find_eocd(&tail, file_size).unwrap();
        assert_eq!(
            res,
            EocdLookup::NeedZip64Eocd {
                zip64_eocd_offset: forged_offset
            }
        );
    }

    #[test]
    fn inspect_zip_passes_actual_eocd_offset_for_zip64_outside_tail() {
        // Build a minimal >65558-byte archive where ZIP64 EOCD sits before the 65558-byte tail
        // so inspect_zip takes the NeedZip64Eocd branch and forwards actual eocd_offset.
        let z64_off = 0usize;
        let cd_off = 56usize;
        let padding_after_cd = 66_000usize;
        let loc_off = cd_off + padding_after_cd;
        let eocd_off = loc_off + 20;
        let total_len = eocd_off + 22;
        let mut zip = vec![0u8; total_len];

        zip[z64_off..z64_off + 4].copy_from_slice(&ZIP64_EOCD_SIG.to_le_bytes());
        zip[z64_off + 4..z64_off + 12].copy_from_slice(&44u64.to_le_bytes());
        zip[z64_off + 32..z64_off + 40].copy_from_slice(&0u64.to_le_bytes());
        zip[z64_off + 40..z64_off + 48].copy_from_slice(&0u64.to_le_bytes());
        zip[z64_off + 48..z64_off + 56].copy_from_slice(&(cd_off as u64).to_le_bytes());

        zip[loc_off..loc_off + 4].copy_from_slice(&ZIP64_EOCD_LOC_SIG.to_le_bytes());
        zip[loc_off + 8..loc_off + 16].copy_from_slice(&(z64_off as u64).to_le_bytes());
        zip[loc_off + 16..loc_off + 20].copy_from_slice(&1u32.to_le_bytes());

        zip[eocd_off..eocd_off + 4].copy_from_slice(&EOCD_SIG.to_le_bytes());
        zip[eocd_off + 10..eocd_off + 12].copy_from_slice(&0xFFFFu16.to_le_bytes());
        zip[eocd_off + 12..eocd_off + 16].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        zip[eocd_off + 16..eocd_off + 20].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());

        let tail = &zip[zip.len() - 65_558..];
        let (lookup, got_eocd_off) = find_eocd_with_offset(tail, zip.len() as u64).unwrap();
        assert_eq!(got_eocd_off, eocd_off as u64);
        assert_eq!(
            lookup,
            EocdLookup::NeedZip64Eocd {
                zip64_eocd_offset: z64_off as u64
            }
        );

        let inspected = inspect_zip(&zip, None).unwrap();
        assert!(inspected.entries.is_empty());
    }
}

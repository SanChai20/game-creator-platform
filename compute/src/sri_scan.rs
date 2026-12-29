use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use memchr::{memchr, memchr2, memmem};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

const MAX_DATA_DEPTH: usize = 4;
const DEFAULT_SEARCH_TOTAL: usize = 256 * 1024 * 1024;
const VIEW_STEP: usize = 4 * 1024 * 1024;
const VIEW_OVERLAP: usize = 1024;

#[derive(Debug, Deserialize)]
pub struct SriFileEntry {
    pub path: String,
    pub len: u32,
}

#[derive(Debug, Deserialize)]
pub struct SriScanHeader {
    pub digests: Vec<String>,
    #[serde(default = "default_budget", rename = "depthBudgetBytes")]
    pub depth_budget_bytes: usize,
    pub files: Vec<SriFileEntry>,
}

fn default_budget() -> usize {
    DEFAULT_SEARCH_TOTAL
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct SriScanResponse {
    pub hits: HashMap<String, String>,
    pub blind: Option<String>,
    #[serde(rename = "budgetUsed")]
    pub budget_used: usize,
}

fn parse_framed(input: &[u8]) -> Result<(&[u8], &[u8]), String> {
    if input.len() < 4 {
        return Err("sri_scan framed input too short (< 4 bytes)".to_string());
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

#[inline]
fn is_b64_run_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'_' || b == b'-'
}

#[inline]
fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Apply the exact 3-pass unescaping of `searchView` in `src/player-build.js`:
/// 1. `\u00([0-7][0-9a-fA-F])` -> char
/// 2. `\\([/+=])` -> `$1`
/// 3. `%([0-7][0-9a-fA-F])` -> char
fn unescape_view(chunk: &[u8], tmp: &mut Vec<u8>, out: &mut Vec<u8>) {
    // Pass 1: \u00xx (only 0x00..=0x7F)
    tmp.clear();
    let n = chunk.len();
    let mut i = 0usize;
    while i < n {
        if i + 5 < n
            && chunk[i] == b'\\'
            && chunk[i + 1] == b'u'
            && chunk[i + 2] == b'0'
            && chunk[i + 3] == b'0'
            && (b'0'..=b'7').contains(&chunk[i + 4])
        {
            if let Some(lo) = hex_val(chunk[i + 5]) {
                let hi = chunk[i + 4] - b'0';
                tmp.push((hi << 4) | lo);
                i += 6;
                continue;
            }
        }
        tmp.push(chunk[i]);
        i += 1;
    }

    // Pass 2: \/ \+ \=
    out.clear();
    let m = tmp.len();
    let mut j = 0usize;
    while j < m {
        if j + 1 < m && tmp[j] == b'\\' && matches!(tmp[j + 1], b'/' | b'+' | b'=') {
            out.push(tmp[j + 1]);
            j += 2;
            continue;
        }
        out.push(tmp[j]);
        j += 1;
    }

    // Pass 3: %xx (in-place since output <= input)
    let k = out.len();
    let mut r = 0usize;
    let mut w = 0usize;
    while r < k {
        if r + 2 < k && out[r] == b'%' && (b'0'..=b'7').contains(&out[r + 1]) {
            if let Some(lo) = hex_val(out[r + 2]) {
                let hi = out[r + 1] - b'0';
                out[w] = (hi << 4) | lo;
                w += 1;
                r += 3;
                continue;
            }
        }
        out[w] = out[r];
        w += 1;
        r += 1;
    }
    out.truncate(w);
}

fn scan_view_slice(
    view: &[u8],
    want: &HashSet<Vec<u8>>,
    norm_buf: &mut Vec<u8>,
    hits: &mut HashMap<String, String>,
    file_path: &str,
) {
    let n = view.len();
    let mut i = 0usize;
    while i < n {
        if !is_b64_run_byte(view[i]) {
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        while i < n && is_b64_run_byte(view[i]) {
            i += 1;
        }
        let run_len = i - start;
        if run_len < 43 {
            continue;
        }
        norm_buf.clear();
        norm_buf.reserve(run_len);
        for &b in &view[start..i] {
            norm_buf.push(match b {
                b'-' => b'+',
                b'_' => b'/',
                _ => b,
            });
        }
        // Check whole run and suffixes of length 43 (SHA-256), 64 (SHA-384), 86 (SHA-512)
        if want.contains(norm_buf.as_slice()) {
            if let Ok(s) = std::str::from_utf8(norm_buf) {
                hits.entry(s.to_string()).or_insert_with(|| file_path.to_string());
            }
        }
        for &suf_len in &[43usize, 64, 86] {
            if run_len > suf_len {
                let cand = &norm_buf[run_len - suf_len..];
                if want.contains(cand) {
                    if let Ok(s) = std::str::from_utf8(cand) {
                        hits.entry(s.to_string()).or_insert_with(|| file_path.to_string());
                    }
                }
            }
        }
    }
}

fn search_view(
    bytes: &[u8],
    want: &HashSet<Vec<u8>>,
    hits: &mut HashMap<String, String>,
    file_path: &str,
    tmp_a: &mut Vec<u8>,
    tmp_b: &mut Vec<u8>,
    norm_buf: &mut Vec<u8>,
) {
    if bytes.len() < 43 || want.is_empty() {
        return;
    }
    let mut at = 0usize;
    while at < bytes.len() {
        let end = bytes.len().min(at + VIEW_STEP + VIEW_OVERLAP);
        let chunk = &bytes[at..end];
        if memchr2(b'\\', b'%', chunk).is_some() {
            unescape_view(chunk, tmp_a, tmp_b);
            scan_view_slice(tmp_b, want, norm_buf, hits, file_path);
        } else {
            scan_view_slice(chunk, want, norm_buf, hits, file_path);
        }
        at += VIEW_STEP;
    }
}

fn header_is_base64(head: &[u8]) -> bool {
    // Matches `/;\s*base64\s*$/i.test(head.replace(/\\u003[bB]/g, ';'))`
    // Replace \u003b / \u003B with ;
    let mut cleaned = Vec::with_capacity(head.len());
    let mut i = 0usize;
    while i < head.len() {
        if i + 5 < head.len()
            && head[i] == b'\\'
            && head[i + 1] == b'u'
            && head[i + 2] == b'0'
            && head[i + 3] == b'0'
            && head[i + 4] == b'3'
            && (head[i + 5] == b'b' || head[i + 5] == b'B')
        {
            cleaned.push(b';');
            i += 6;
        } else {
            cleaned.push(head[i]);
            i += 1;
        }
    }
    let mut end = cleaned.len();
    while end > 0 && cleaned[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    if end < 6 {
        return false;
    }
    if !cleaned[end - 6..end].eq_ignore_ascii_case(b"base64") {
        return false;
    }
    let mut pre = end - 6;
    while pre > 0 && cleaned[pre - 1].is_ascii_whitespace() {
        pre -= 1;
    }
    pre > 0 && cleaned[pre - 1] == b';'
}

fn data_url_bodies(bytes: &[u8], data_finder: &memmem::Finder<'_>) -> Vec<Vec<u8>> {
    let mut out_bodies = Vec::new();
    let n = bytes.len();
    let mut search_from = 0usize;
    while let Some(rel) = data_finder.find(&bytes[search_from..]) {
        let i = search_from + rel;
        let head_start = i + 5;
        if head_start >= n {
            break;
        }
        let head_lim = n.min(head_start + 512);
        let Some(comma_rel) = memchr(b',', &bytes[head_start..head_lim]) else {
            search_from = i + 1;
            continue;
        };
        let head = &bytes[head_start..head_start + comma_rel];
        if !header_is_base64(head) {
            search_from = i + 1;
            continue;
        }
        let mut j = head_start + comma_rel + 1;
        let mut body = Vec::new();
        while j < n {
            let c = bytes[j];
            if is_b64_run_byte(c) {
                body.push(match c {
                    b'-' => b'+',
                    b'_' => b'/',
                    _ => c,
                });
                j += 1;
            } else if c == b'\\' && j + 1 < n && bytes[j + 1] == b'/' {
                body.push(b'/');
                j += 2;
            } else if c == b'%' && j + 2 < n {
                let d1 = bytes[j + 1];
                let d2 = bytes[j + 2];
                match (d1, d2) {
                    (b'2', b'b' | b'B') => {
                        body.push(b'+');
                        j += 3;
                    }
                    (b'2', b'f' | b'F') => {
                        body.push(b'/');
                        j += 3;
                    }
                    (b'3', b'd' | b'D') => {
                        // padding '=' ignored (same as JS `if (v !== 61) part.push(v)`)
                        j += 3;
                    }
                    _ => break,
                }
            } else if matches!(c, b'=' | b'\n' | b'\r' | b' ' | b'\t') {
                j += 1;
            } else {
                break;
            }
        }
        search_from = if j > i { j } else { i + 1 };

        let whole = if body.len() % 4 == 1 {
            body.len() - 1
        } else {
            body.len()
        };
        if whole < 4 {
            continue;
        }
        body.truncate(whole);
        while body.len() % 4 != 0 {
            body.push(b'=');
        }
        if let Ok(decoded) = STANDARD.decode(&body) {
            out_bodies.push(decoded);
        }
    }
    out_bodies
}

fn digests_in(
    bytes: &[u8],
    want: &HashSet<Vec<u8>>,
    hits: &mut HashMap<String, String>,
    file_path: &str,
    budget_left: &mut i64,
    depth: usize,
    data_finder: &memmem::Finder<'_>,
    tmp_a: &mut Vec<u8>,
    tmp_b: &mut Vec<u8>,
    norm_buf: &mut Vec<u8>,
) -> Result<(), ()> {
    *budget_left -= bytes.len() as i64;
    if *budget_left < 0 {
        return Err(());
    }
    search_view(bytes, want, hits, file_path, tmp_a, tmp_b, norm_buf);

    if memchr(0, bytes).is_some() {
        *budget_left -= bytes.len() as i64;
        if *budget_left < 0 {
            return Err(());
        }
        let stripped: Vec<u8> = bytes.iter().copied().filter(|&b| b != 0).collect();
        search_view(&stripped, want, hits, file_path, tmp_a, tmp_b, norm_buf);
        if depth < MAX_DATA_DEPTH {
            for body in data_url_bodies(&stripped, data_finder) {
                digests_in(
                    &body,
                    want,
                    hits,
                    file_path,
                    budget_left,
                    depth + 1,
                    data_finder,
                    tmp_a,
                    tmp_b,
                    norm_buf,
                )?;
            }
        }
    }

    if depth < MAX_DATA_DEPTH {
        for body in data_url_bodies(bytes, data_finder) {
            digests_in(
                &body,
                want,
                hits,
                file_path,
                budget_left,
                depth + 1,
                data_finder,
                tmp_a,
                tmp_b,
                norm_buf,
            )?;
        }
    }
    Ok(())
}

pub fn scan_sri_files(
    digests: &[String],
    depth_budget_bytes: usize,
    files: &[(&str, &[u8])],
) -> SriScanResponse {
    let want: HashSet<Vec<u8>> = digests
        .iter()
        .map(|d| {
            d.trim_end_matches('=')
                .bytes()
                .map(|b| match b {
                    b'-' => b'+',
                    b'_' => b'/',
                    _ => b,
                })
                .collect::<Vec<u8>>()
        })
        .filter(|v| !v.is_empty())
        .collect();

    let mut hits: HashMap<String, String> = HashMap::new();
    let mut budget_left = depth_budget_bytes as i64;
    let mut blind: Option<String> = None;
    let data_finder = memmem::Finder::new(b"data:");
    let mut tmp_a = Vec::new();
    let mut tmp_b = Vec::new();
    let mut norm_buf = Vec::new();

    for &(path, bytes) in files {
        if bytes.is_empty() {
            continue;
        }
        if (bytes.len() as i64) > budget_left {
            blind = Some(path.to_string());
            break;
        }
        if digests_in(
            bytes,
            &want,
            &mut hits,
            path,
            &mut budget_left,
            0,
            &data_finder,
            &mut tmp_a,
            &mut tmp_b,
            &mut norm_buf,
        )
        .is_err()
        {
            blind = Some(path.to_string());
            break;
        }
    }

    let budget_used = (depth_budget_bytes as i64 - budget_left.max(0)) as usize;
    SriScanResponse {
        hits,
        blind,
        budget_used,
    }
}

pub fn handle_sri_scan(input: &[u8]) -> Result<Vec<u8>, String> {
    let (hdr_bytes, payload) = parse_framed(input)?;
    let hdr: SriScanHeader =
        serde_json::from_slice(hdr_bytes).map_err(|e| format!("invalid sri_scan header: {e}"))?;

    let mut files: Vec<(&str, &[u8])> = Vec::with_capacity(hdr.files.len());
    let mut off = 0usize;
    for entry in &hdr.files {
        let len = entry.len as usize;
        let end = off
            .checked_add(len)
            .ok_or_else(|| "sri_scan file length overflow".to_string())?;
        if end > payload.len() {
            return Err(format!(
                "sri_scan slice out of bounds for {}: {}..{} > {}",
                entry.path,
                off,
                end,
                payload.len()
            ));
        }
        files.push((entry.path.as_str(), &payload[off..end]));
        off = end;
    }

    let resp = scan_sri_files(&hdr.digests, hdr.depth_budget_bytes, &files);
    serde_json::to_vec(&resp).map_err(|e| format!("json encode error: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_escaped_nested_data_url_and_utf16_digests() {
        let d1 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let d2 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
        let d3 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

        let escaped = format!(
            "{{\"sri\":\"sha384-{}\"}}",
            format!("{d1}a+b/c").replace('+', "\\u002B").replace('/', "\\/")
        );
        // Put d1 directly with escapes (43 chars for base64 SHA-256)
        let d1_esc = "AAAA+BBBB/CCCCDDDD+EEEE/FFFFGGGG+HHHH/IIIIJ"; // 43 chars
        let json_payload = format!(
            "{{\"sri\":\"sha384-{}\"}}",
            d1_esc.replace('+', "\\u002B").replace('/', "\\/")
        );

        let inner_json = format!("{{\"digest\":\"sha256-{d2}\"}}");
        let inner_b64 = STANDARD.encode(inner_json.as_bytes());
        let data_payload = format!("loader(\"data:application/json;base64,{inner_b64}\");");

        let utf16_str = format!("prefix sha512-{d3} suffix");
        let mut utf16_bytes = Vec::new();
        for u in utf16_str.encode_utf16() {
            utf16_bytes.extend_from_slice(&u.to_le_bytes());
        }

        let res = scan_sri_files(
            &[d1_esc.to_string(), d2.to_string(), d3.to_string()],
            10 * 1024 * 1024,
            &[
                ("assets/manifest.json", json_payload.as_bytes()),
                ("assets/data-url.txt", data_payload.as_bytes()),
                ("assets/utf16.bin", &utf16_bytes),
            ],
        );
        assert_eq!(res.blind, None);
        assert_eq!(res.hits.get(d1_esc).map(String::as_str), Some("assets/manifest.json"));
        assert_eq!(res.hits.get(d2).map(String::as_str), Some("assets/data-url.txt"));
        assert_eq!(res.hits.get(d3).map(String::as_str), Some("assets/utf16.bin"));
        let _ = escaped;
    }

    #[test]
    fn enforces_budget_and_reports_blind_file() {
        let big = vec![b'a'; 1000];
        let res = scan_sri_files(&[], 500, &[("pack.json", &big)]);
        assert_eq!(res.blind.as_deref(), Some("pack.json"));
    }
}

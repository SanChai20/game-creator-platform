use archive_guard::asset_path::Encoding;
use archive_guard::hash::sha256_hex;
use archive_guard::inflate::inflate_start_with_step;
use archive_guard::magic::{non_web_tail, non_web_upload, UPLOAD_HEAD};
use archive_guard::zip_stream::{extract_entry_bytes, inspect_zip, METHOD_STORE};
use serde::{Deserialize, Serialize};

const MAX_BATCH_EXTRACT_BYTES: usize = 128 * 1024 * 1024;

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
struct NonWebUploadHeader {
    path: String,
    #[serde(default)]
    whole: Option<bool>,
}

#[derive(Debug, Serialize)]
struct NonWebUploadResponse {
    bad: Option<String>,
}

pub fn handle_non_web_upload(input: &[u8]) -> Result<Vec<u8>, String> {
    let (hdr_bytes, head) = parse_framed(input)?;
    let hdr: NonWebUploadHeader =
        serde_json::from_slice(hdr_bytes).map_err(|e| format!("invalid non-web-upload json: {e}"))?;
    let whole = hdr.whole.unwrap_or(head.len() < UPLOAD_HEAD);
    let bad = non_web_upload(head, &hdr.path, whole);
    serde_json::to_vec(&NonWebUploadResponse { bad })
        .map_err(|e| format!("json encode error: {e}"))
}

#[derive(Debug, Deserialize)]
struct InflateHeader {
    #[serde(alias = "encoding")]
    kind: String,
    #[serde(default = "default_want")]
    want: usize,
    #[serde(default = "default_whole")]
    whole: bool,
    #[serde(default = "default_step")]
    step: Option<usize>,
}

fn default_want() -> usize {
    512
}
fn default_whole() -> bool {
    true
}
fn default_step() -> Option<usize> {
    Some(256)
}

#[derive(Debug, Serialize)]
struct InflateResponseHeader {
    error: Option<String>,
    trunc: bool,
    full: bool,
    ended: bool,
    len: usize,
}

pub fn handle_inflate(input: &[u8]) -> Result<Vec<u8>, String> {
    let (hdr_bytes, raw) = parse_framed(input)?;
    let hdr: InflateHeader =
        serde_json::from_slice(hdr_bytes).map_err(|e| format!("invalid inflate json: {e}"))?;
    let enc = match hdr.kind.as_str() {
        "gzip" | "gz" => Encoding::Gzip,
        "br" | "brotli" => Encoding::Br,
        other => return Err(format!("unsupported inflate kind '{other}'")),
    };
    if hdr.want == 0 {
        return encode_binary_response(
            &InflateResponseHeader {
                error: None,
                trunc: true,
                full: true,
                ended: false,
                len: 0,
            },
            &[],
        );
    }
    let step = hdr.step.unwrap_or(256).max(1);
    let res = inflate_start_with_step(raw, enc, hdr.want, hdr.whole, step);
    let resp_hdr = InflateResponseHeader {
        error: res.error,
        trunc: res.full,
        full: res.full,
        ended: res.ended,
        len: res.bytes.len(),
    };
    encode_binary_response(&resp_hdr, &res.bytes)
}

#[derive(Debug, Serialize)]
struct ZipInspectEntryOut {
    #[serde(rename = "rawName")]
    raw_name: String,
    #[serde(rename = "cleanPath")]
    clean_path: Option<String>,
    #[serde(rename = "compressedSize")]
    compressed_size: u64,
    #[serde(rename = "originalSize")]
    original_size: u64,
    method: u16,
    crc32: u32,
    #[serde(rename = "localHeaderOffset")]
    local_header_offset: u64,
    #[serde(rename = "dataOffset")]
    data_offset: Option<u64>,
    #[serde(rename = "isDir")]
    is_dir: bool,
    skipped: bool,
}

#[derive(Debug, Serialize)]
struct ZipInspectOut {
    entries: Vec<ZipInspectEntryOut>,
    dupes: Vec<String>,
    conflicts: Vec<String>,
    skipped: Vec<String>,
    #[serde(rename = "totalUncompressed")]
    total_uncompressed: u64,
    #[serde(rename = "browserTotalBytes")]
    browser_total_bytes: u64,
    #[serde(rename = "serverTotalBytes")]
    server_total_bytes: u64,
}

pub fn handle_zip_inspect(input: &[u8]) -> Result<Vec<u8>, String> {
    let res = inspect_zip(input, None)?;
    let mut total_uncompressed: u64 = 0;
    let mut entries = Vec::with_capacity(res.entries.len());
    for e in res.entries {
        if !e.is_dir {
            if e.method == METHOD_STORE && e.compressed_size != e.original_size {
                return Err(format!(
                    "zip entry '{}' is stored with mismatched compressed ({}) and original ({}) sizes",
                    e.raw_name, e.compressed_size, e.original_size
                ));
            }
            total_uncompressed = total_uncompressed
                .checked_add(e.original_size)
                .ok_or_else(|| "zip total uncompressed size overflow".to_string())?;
        }
        entries.push(ZipInspectEntryOut {
            raw_name: e.raw_name,
            clean_path: e.clean_path,
            compressed_size: e.compressed_size,
            original_size: e.original_size,
            method: e.method,
            crc32: e.crc32,
            local_header_offset: e.local_header_offset,
            data_offset: e.data_offset,
            is_dir: e.is_dir,
            skipped: e.skipped,
        });
    }
    let out = ZipInspectOut {
        entries,
        dupes: res.dupes,
        conflicts: res.conflicts,
        skipped: res.skipped,
        total_uncompressed,
        browser_total_bytes: res.browser_total_bytes,
        server_total_bytes: res.server_total_bytes,
    };
    serde_json::to_vec(&out).map_err(|e| format!("json encode error: {e}"))
}

#[derive(Debug, Deserialize)]
struct ZipExtractEntryIn {
    #[serde(rename = "rawName")]
    raw_name: String,
    #[serde(default, rename = "cleanPath")]
    clean_path: Option<String>,
    method: u16,
    #[serde(rename = "originalSize")]
    original_size: u64,
    crc32: u32,
    #[serde(rename = "sliceOffset")]
    slice_offset: usize,
    #[serde(rename = "compressedSize")]
    compressed_size: usize,
    #[serde(default, rename = "checkNonWeb")]
    check_non_web: bool,
}

#[derive(Debug, Deserialize)]
struct ZipExtractHeader {
    #[serde(rename = "batchEntries")]
    batch_entries: Vec<ZipExtractEntryIn>,
}

#[derive(Debug, Serialize)]
struct ZipExtractResultEntry {
    #[serde(rename = "rawName")]
    raw_name: String,
    size: u64,
    len: usize,
    sha: String,
    bad: Option<String>,
}

#[derive(Debug, Serialize)]
struct ZipExtractResponseHeader {
    results: Vec<ZipExtractResultEntry>,
}

pub fn handle_zip_extract(input: &[u8]) -> Result<Vec<u8>, String> {
    let (hdr_bytes, packed) = parse_framed(input)?;
    let hdr: ZipExtractHeader =
        serde_json::from_slice(hdr_bytes).map_err(|e| format!("invalid zip-extract json: {e}"))?;

    let mut total_expected: usize = 0;
    for entry in &hdr.batch_entries {
        let end = entry
            .slice_offset
            .checked_add(entry.compressed_size)
            .ok_or_else(|| format!("slice offset overflow for '{}'", entry.raw_name))?;
        if end > packed.len() {
            return Err(format!(
                "slice [{}, {}) for '{}' exceeds payload length {}",
                entry.slice_offset,
                end,
                entry.raw_name,
                packed.len()
            ));
        }
        let orig = usize::try_from(entry.original_size)
            .map_err(|_| format!("originalSize overflow for '{}'", entry.raw_name))?;
        total_expected = total_expected
            .checked_add(orig)
            .ok_or_else(|| "batch total extracted size overflow".to_string())?;
        if total_expected > MAX_BATCH_EXTRACT_BYTES {
            return Err(format!(
                "batch extracted size exceeds {MAX_BATCH_EXTRACT_BYTES} byte limit"
            ));
        }
    }

    let mut results = Vec::with_capacity(hdr.batch_entries.len());
    let mut out_payload = Vec::with_capacity(total_expected.min(16 * 1024 * 1024));

    for entry in &hdr.batch_entries {
        let slice = &packed[entry.slice_offset..entry.slice_offset + entry.compressed_size];
        let label = entry.clean_path.as_deref().unwrap_or(&entry.raw_name);
        let extracted =
            extract_entry_bytes(slice, entry.method, entry.original_size, entry.crc32).map_err(
                |e| {
                    if let Some(rest) = e.strip_prefix("entry ") {
                        format!("{label} {rest}")
                    } else {
                        format!("{label}: {e}")
                    }
                },
            )?;
        let sha = sha256_hex(&extracted);
        let bad = if entry.check_non_web {
            let head = &extracted[..extracted.len().min(UPLOAD_HEAD)];
            let mut msg = non_web_upload(head, label, extracted.len() <= UPLOAD_HEAD);
            if msg.is_none() && extracted.len() > UPLOAD_HEAD {
                msg = non_web_tail(&extracted[extracted.len() - 512..]).map(|s| s.to_string());
            }
            msg
        } else {
            None
        };
        results.push(ZipExtractResultEntry {
            raw_name: entry.raw_name.clone(),
            size: entry.original_size,
            len: extracted.len(),
            sha,
            bad,
        });
        out_payload.extend_from_slice(&extracted);
    }

    encode_binary_response(&ZipExtractResponseHeader { results }, &out_payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use archive_guard::zip_stream::METHOD_DEFLATE;

    fn frame(json: &str, payload: &[u8]) -> Vec<u8> {
        let jb = json.as_bytes();
        let mut out = Vec::with_capacity(4 + jb.len() + payload.len());
        out.extend_from_slice(&(jb.len() as u32).to_le_bytes());
        out.extend_from_slice(jb);
        out.extend_from_slice(payload);
        out
    }

    // Build a deterministic minimal ZIP with Store and Deflate (uncompressed deflate block) entries.
    fn deflate_stored_block(data: &[u8]) -> Vec<u8> {
        // RFC 1951 non-compressed deflate blocks (BFINAL=1 for last block, BTYPE=00)
        let mut out = Vec::new();
        if data.is_empty() {
            out.push(0x01); // BFINAL=1, BTYPE=00
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&(!0u16).to_le_bytes());
            return out;
        }
        let chunks: Vec<&[u8]> = data.chunks(65535).collect();
        for (i, ch) in chunks.iter().enumerate() {
            let last = i + 1 == chunks.len();
            out.push(if last { 0x01 } else { 0x00 });
            let len = ch.len() as u16;
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&(!len).to_le_bytes());
            out.extend_from_slice(ch);
        }
        out
    }

    fn crc32_of(data: &[u8]) -> u32 {
        // Simple IEEE CRC32
        let mut crc = 0xFFFF_FFFFu32;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn gzip_stored_block(data: &[u8]) -> Vec<u8> {
        let mut out = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3];
        out.extend_from_slice(&deflate_stored_block(data));
        out.extend_from_slice(&crc32_of(data).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out
    }

    fn build_test_zip(entries: &[(&str, &[u8], u16)]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut cd = Vec::new();
        for &(name, data, method) in entries {
            let crc = crc32_of(data);
            let comp = match method {
                METHOD_STORE => data.to_vec(),
                METHOD_DEFLATE => deflate_stored_block(data),
                _ => panic!("unsupported method"),
            };
            let local_off = out.len() as u32;
            let nb = name.as_bytes();
            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0x0800u16.to_le_bytes());
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(nb);
            out.extend_from_slice(&comp);

            cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0x0800u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&crc.to_le_bytes());
            cd.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&local_off.to_le_bytes());
            cd.extend_from_slice(nb);
        }
        let cd_off = out.len() as u32;
        let cd_size = cd.len() as u32;
        out.extend_from_slice(&cd);
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_off.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn non_web_upload_roundtrip_and_padding_bomb() {
        let mut exe = vec![0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00];
        exe.resize(128, 1);
        let gz = gzip_stored_block(&exe);
        let res_bytes = handle_non_web_upload(&frame(
            r#"{"path":"Build/Web.data.gz","whole":true}"#,
            &gz,
        ))
        .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&res_bytes).unwrap();
        assert!(v["bad"].as_str().unwrap().contains("Windows program"));

        let ok_bytes = handle_non_web_upload(&frame(
            r#"{"path":"game.js","whole":true}"#,
            b"console.log('ok');",
        ))
        .unwrap();
        let ok_v: serde_json::Value = serde_json::from_slice(&ok_bytes).unwrap();
        assert!(ok_v["bad"].is_null());

        // 64 KB padding bomb head with whole=false
        let mut padded = vec![0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3];
        padded.resize(65_536, b'a');
        let pad_res = handle_non_web_upload(&frame(
            r#"{"path":"Build/Web.data.gz","whole":false}"#,
            &padded,
        ))
        .unwrap();
        let pad_v: serde_json::Value = serde_json::from_slice(&pad_res).unwrap();
        assert!(pad_v["bad"].as_str().unwrap().contains("decompress to nothing"));
    }

    #[test]
    fn inflate_bounded_and_padding_bomb() {
        let gz = gzip_stored_block(b"GCP.ready(); // hello world");
        let bin = handle_inflate(&frame(
            r#"{"kind":"gzip","want":12,"whole":true,"step":16}"#,
            &gz,
        ))
        .unwrap();
        let (hdr_b, payload) = parse_framed(&bin).unwrap();
        let hdr: serde_json::Value = serde_json::from_slice(hdr_b).unwrap();
        assert_eq!(hdr["trunc"], true);
        assert_eq!(hdr["full"], true);
        assert_eq!(hdr["ended"], false);
        assert!(hdr["error"].is_null());
        assert_eq!(payload, b"GCP.ready();");

        // Padding bomb rejected when whole=true
        let mut padded = vec![0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3];
        padded.resize(70_000, b'a');
        let pad_bin = handle_inflate(&frame(
            r#"{"kind":"gzip","want":512,"whole":true}"#,
            &padded,
        ))
        .unwrap();
        let (pad_hdr_b, pad_payload) = parse_framed(&pad_bin).unwrap();
        let pad_hdr: serde_json::Value = serde_json::from_slice(pad_hdr_b).unwrap();
        assert!(pad_hdr["error"].as_str().unwrap().contains("padding bomb"));
        assert!(pad_payload.is_empty());
    }

    #[test]
    fn zip_inspect_and_slice_extract_and_mismatches() {
        let html = b"<!doctype html><script>console.log(1)</script>";
        let exe = [0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x01, 0x02];
        let zip = build_test_zip(&[
            ("build/index.html", html, METHOD_DEFLATE),
            ("build/bin/evil.bin", &exe, METHOD_STORE),
        ]);

        let insp_bytes = handle_zip_inspect(&zip).unwrap();
        let insp: serde_json::Value = serde_json::from_slice(&insp_bytes).unwrap();
        let entries = insp["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["cleanPath"], "index.html");
        assert_eq!(entries[1]["cleanPath"], "bin/evil.bin");
        assert_eq!(
            insp["totalUncompressed"].as_u64().unwrap(),
            (html.len() + exe.len()) as u64
        );

        let off0 = entries[0]["dataOffset"].as_u64().unwrap() as usize;
        let csz0 = entries[0]["compressedSize"].as_u64().unwrap() as usize;
        let off1 = entries[1]["dataOffset"].as_u64().unwrap() as usize;
        let csz1 = entries[1]["compressedSize"].as_u64().unwrap() as usize;

        let mut packed = Vec::new();
        packed.extend_from_slice(&zip[off0..off0 + csz0]);
        packed.extend_from_slice(&zip[off1..off1 + csz1]);

        let req_json = serde_json::json!({
            "batchEntries": [
                {
                    "rawName": entries[0]["rawName"],
                    "cleanPath": entries[0]["cleanPath"],
                    "method": entries[0]["method"],
                    "originalSize": entries[0]["originalSize"],
                    "crc32": entries[0]["crc32"],
                    "sliceOffset": 0,
                    "compressedSize": csz0,
                    "checkNonWeb": true
                },
                {
                    "rawName": entries[1]["rawName"],
                    "cleanPath": entries[1]["cleanPath"],
                    "method": entries[1]["method"],
                    "originalSize": entries[1]["originalSize"],
                    "crc32": entries[1]["crc32"],
                    "sliceOffset": csz0,
                    "compressedSize": csz1,
                    "checkNonWeb": true
                }
            ]
        });

        let ext_bin = handle_zip_extract(&frame(&req_json.to_string(), &packed)).unwrap();
        let (ext_hdr_b, ext_payload) = parse_framed(&ext_bin).unwrap();
        let ext_hdr: serde_json::Value = serde_json::from_slice(ext_hdr_b).unwrap();
        let results = ext_hdr["results"].as_array().unwrap();
        assert_eq!(results.len(), 2);
        assert!(results[0]["bad"].is_null());
        assert_eq!(results[0]["len"].as_u64().unwrap(), html.len() as u64);
        assert!(results[1]["bad"]
            .as_str()
            .unwrap()
            .contains("Windows program"));
        assert_eq!(&ext_payload[..html.len()], html);
        assert_eq!(&ext_payload[html.len()..], &exe);

        // Overstated size mismatch (declared 999, actual html.len()) -> rejected
        let mut bad_under = req_json.clone();
        bad_under["batchEntries"][0]["originalSize"] = serde_json::json!(999);
        let err_under = handle_zip_extract(&frame(&bad_under.to_string(), &packed)).unwrap_err();
        assert!(err_under.contains("unpacks to"), "got: {err_under}");

        // Understated size mismatch (zip bomb: declared 4, actual html.len()) -> rejected
        let mut bad_over = req_json.clone();
        bad_over["batchEntries"][0]["originalSize"] = serde_json::json!(4);
        let err_over = handle_zip_extract(&frame(&bad_over.to_string(), &packed)).unwrap_err();
        assert!(err_over.contains("more than"), "got: {err_over}");

        // CRC32 mismatch -> rejected
        let mut bad_crc = req_json.clone();
        bad_crc["batchEntries"][0]["crc32"] = serde_json::json!(0xdead_beefu32);
        let err_crc = handle_zip_extract(&frame(&bad_crc.to_string(), &packed)).unwrap_err();
        assert!(err_crc.contains("CRC32 mismatch"), "got: {err_crc}");
    }
}

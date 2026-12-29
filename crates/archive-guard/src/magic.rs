use crate::asset_path::{is_text_ext, parse_asset_path, Encoding};
use crate::inflate::inflate_start;

/// How much of an upload's start the checks look at (`src/upload-check.js:UPLOAD_HEAD`).
pub const UPLOAD_HEAD: usize = 65_536;

/// Exact parity with `src/web-only.js:nonWebContent`.
pub fn non_web_content(b: &[u8], path: &str) -> Option<&'static str> {
    if b.len() < 4 {
        return None;
    }
    if b.starts_with(&[0x4d, 0x5a]) {
        return Some("a Windows program (exe or dll)");
    }
    if b.starts_with(&[0x7f, 0x45, 0x4c, 0x46]) {
        return Some("a Linux or Android program (ELF)");
    }
    if b.starts_with(&[0xfe, 0xed, 0xfa])
        || b[1..4] == [0xfa, 0xed, 0xfe]
        || b.starts_with(&[0xca, 0xfe, 0xba, 0xbe])
    {
        return Some("a macOS or iOS program (Mach-O) or a Java class");
    }
    if b.starts_with(b"dex\n") {
        return Some("Android bytecode (dex)");
    }
    if b.starts_with(&[0x50, 0x4b, 0x03, 0x04]) || b.starts_with(&[0x50, 0x4b, 0x05, 0x06]) {
        return Some("a zip archive (zip, apk, ipa, jar or similar)");
    }
    let asset = parse_asset_path(path);
    let gzip_named = asset.encoding == Some(Encoding::Gzip) || asset.ext == "unityweb";
    if b.starts_with(b"Rar!")
        || b.starts_with(&[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])
        || b.starts_with(&[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])
        || b.starts_with(b"BZh")
        || (b.starts_with(&[0x1f, 0x8b]) && !gzip_named)
    {
        return Some("a compressed archive (rar, 7z, xz, bzip2 or gzip)");
    }
    if asset.encoding == Some(Encoding::Gzip) && !b.starts_with(&[0x1f, 0x8b]) {
        return Some("not gzip data, though its name ends in .gz (it would be served as gzip-compressed and fail to load)");
    }
    if b.starts_with(&[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) {
        return Some("a Windows installer or Office file (msi, doc)");
    }
    if b.starts_with(b"!<arch>") {
        return Some("a Debian package or static library");
    }
    if b.starts_with(&[0xed, 0xab, 0xee, 0xdb]) {
        return Some("an RPM package");
    }
    if b.len() > 512 && &b[b.len() - 512..b.len() - 508] == b"koly" {
        return Some("a macOS disk image (dmg)");
    }
    if !(is_text_ext(&asset.ext) && asset.encoding.is_none()) && b.starts_with(b"#!") {
        return Some("a shell script");
    }
    None
}

/// Exact parity with `src/web-only.js:nonWebTail`.
pub fn non_web_tail(tail: &[u8]) -> Option<&'static str> {
    if tail.len() >= 512 && &tail[tail.len() - 512..tail.len() - 508] == b"koly" {
        Some("a macOS disk image (dmg)")
    } else {
        None
    }
}

/// Exact parity with `src/upload-check.js:nonWebUpload`.
pub fn non_web_upload(head: &[u8], path: &str, whole: bool) -> Option<String> {
    if let Some(what) = non_web_content(head, path) {
        return Some(what.to_string());
    }
    let asset = parse_asset_path(path);
    let gzip = head.len() >= 2 && head[0] == 0x1f && head[1] == 0x8b;
    let guess = !gzip && asset.encoding.is_none() && asset.ext == "unityweb";
    if !gzip && asset.encoding != Some(Encoding::Br) && !guess {
        return None;
    }
    let name = if gzip { "gzip" } else { "Brotli" };
    let r = inflate_start(
        head,
        if gzip { Encoding::Gzip } else { Encoding::Br },
        512,
        whole,
    );
    if guess && (r.error.is_some() || r.bytes.is_empty()) {
        return None;
    }
    if r.bytes.is_empty() {
        if r.error.is_some() {
            return Some(if gzip {
                "gzip data that cannot be decompressed".to_string()
            } else {
                "not Brotli data, though its name ends in .br (it would be served as Brotli-compressed and fail to load)".to_string()
            });
        }
        if !r.ended {
            let kb = ((head.len() as f64) / 1024.0).round().max(1.0) as usize;
            return Some(format!(
                "{name} data whose first {kb} KB decompress to nothing, so what it holds cannot be checked"
            ));
        }
        return None;
    }
    let inner_ext = if asset.ext == "unityweb" || asset.ext.is_empty() {
        "data"
    } else {
        asset.ext.as_str()
    };
    let inner_name = format!("inner.{inner_ext}");
    non_web_content(&r.bytes, &inner_name).map(|inner| format!("{inner}, compressed with {name}"))
}

/// Helper that tracks a rolling 512-byte tail buffer without unbounded allocations.
#[derive(Clone)]
pub struct TailRing {
    buf: [u8; 512],
    len: usize,
}

impl Default for TailRing {
    fn default() -> Self {
        Self::new()
    }
}

impl TailRing {
    pub fn new() -> Self {
        Self {
            buf: [0u8; 512],
            len: 0,
        }
    }

    pub fn update(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        if chunk.len() >= 512 {
            self.buf.copy_from_slice(&chunk[chunk.len() - 512..]);
            self.len = 512;
        } else {
            let keep = (self.len + chunk.len()).min(512);
            let drop = (self.len + chunk.len()).saturating_sub(512);
            if drop > 0 && self.len > drop {
                self.buf.copy_within(drop..self.len, 0);
            }
            let write_at = self.len.saturating_sub(drop);
            self.buf[write_at..write_at + chunk.len()].copy_from_slice(chunk);
            self.len = keep;
        }
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.buf[..self.len]
    }
}

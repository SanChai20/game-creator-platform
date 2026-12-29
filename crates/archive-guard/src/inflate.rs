use crate::asset_path::Encoding;
use brotli_decompressor::{BrotliDecompressStream, BrotliResult, BrotliState, StandardAlloc};
use crc32fast::Hasher as Crc32;
use flate2::{Decompress, FlushDecompress, Status};

/// Threshold at which 0 output bytes from compressed input triggers padding-bomb rejection.
pub const PADDING_BOMB_INPUT_THRESHOLD: usize = 65_536;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InflateKind {
    RawDeflate,
    Zlib,
    Gzip,
    Brotli,
}

impl From<Encoding> for InflateKind {
    fn from(enc: Encoding) -> Self {
        match enc {
            Encoding::Br => InflateKind::Brotli,
            Encoding::Gzip => InflateKind::Gzip,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InflateStartResult {
    pub bytes: Vec<u8>,
    pub full: bool,
    pub ended: bool,
    pub error: Option<String>,
}

enum GzipPhase {
    HeaderFixed { buf: [u8; 10], len: usize },
    ExtraLen { buf: [u8; 2], len: usize },
    ExtraBytes { rem: usize },
    FName,
    FComment,
    FHcrc { buf: [u8; 2], len: usize },
    Deflate,
    Trailer { buf: [u8; 8], len: usize },
    Done,
}

struct GzipState {
    phase: GzipPhase,
    flg: u8,
    hdr_crc: Crc32,
    crc: Crc32,
    member_out: u32,
    deflate: Decompress,
}

impl GzipState {
    fn new() -> Self {
        Self {
            phase: GzipPhase::HeaderFixed {
                buf: [0; 10],
                len: 0,
            },
            flg: 0,
            hdr_crc: Crc32::new(),
            crc: Crc32::new(),
            member_out: 0,
            deflate: Decompress::new(false),
        }
    }

    fn reset_member(&mut self) {
        self.phase = GzipPhase::HeaderFixed {
            buf: [0; 10],
            len: 0,
        };
        self.flg = 0;
        self.hdr_crc = Crc32::new();
        self.crc = Crc32::new();
        self.member_out = 0;
        self.deflate.reset(false);
    }

    fn advance_after_header_field(&mut self, from_stage: u8) {
        // Order per RFC 1952: FEXTRA (0) -> FNAME (1) -> FCOMMENT (2) -> FHCRC (3) -> Deflate
        if from_stage < 1 && (self.flg & 0x04) != 0 {
            self.phase = GzipPhase::ExtraLen { buf: [0; 2], len: 0 };
        } else if from_stage < 2 && (self.flg & 0x08) != 0 {
            self.phase = GzipPhase::FName;
        } else if from_stage < 3 && (self.flg & 0x10) != 0 {
            self.phase = GzipPhase::FComment;
        } else if from_stage < 4 && (self.flg & 0x02) != 0 {
            self.phase = GzipPhase::FHcrc { buf: [0; 2], len: 0 };
        } else {
            self.phase = GzipPhase::Deflate;
        }
    }
}

enum InnerDecompressor {
    Flate(Decompress),
    Gzip(GzipState),
    Brotli {
        state: Box<BrotliState<StandardAlloc, StandardAlloc, StandardAlloc>>,
        finished: bool,
    },
}

pub struct StreamInflate {
    inner: InnerDecompressor,
    total_in: u64,
    total_out: u64,
    max_out: Option<u64>,
    ended: bool,
    reject_padding_bomb: bool,
}

impl StreamInflate {
    pub fn new(kind: InflateKind, max_out: Option<u64>) -> Self {
        Self::with_options(kind, max_out, true)
    }

    pub fn with_options(kind: InflateKind, max_out: Option<u64>, reject_padding_bomb: bool) -> Self {
        let inner = match kind {
            InflateKind::RawDeflate => InnerDecompressor::Flate(Decompress::new(false)),
            InflateKind::Zlib => InnerDecompressor::Flate(Decompress::new(true)),
            InflateKind::Gzip => InnerDecompressor::Gzip(GzipState::new()),
            InflateKind::Brotli => InnerDecompressor::Brotli {
                state: Box::new(BrotliState::new(
                    StandardAlloc::default(),
                    StandardAlloc::default(),
                    StandardAlloc::default(),
                )),
                finished: false,
            },
        };
        Self {
            inner,
            total_in: 0,
            total_out: 0,
            max_out,
            ended: false,
            reject_padding_bomb,
        }
    }

    pub fn total_in(&self) -> u64 {
        self.total_in
    }

    pub fn total_out(&self) -> u64 {
        self.total_out
    }

    pub fn is_ended(&self) -> bool {
        self.ended
    }

    fn emit_chunk(
        total_out: &mut u64,
        max_out: Option<u64>,
        chunk: &[u8],
        on_out: &mut impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<bool, String> {
        if chunk.is_empty() {
            return Ok(false);
        }
        let next = *total_out + chunk.len() as u64;
        if let Some(cap) = max_out {
            if next > cap {
                let take = cap.saturating_sub(*total_out) as usize;
                if take > 0 {
                    on_out(&chunk[..take])?;
                    *total_out += take as u64;
                }
                return Ok(true); // reached cap
            }
        }
        on_out(chunk)?;
        *total_out = next;
        Ok(false)
    }

    /// Push compressed bytes. Returns `Ok(true)` if `max_out` was reached or stream completed.
    pub fn push(
        &mut self,
        chunk: &[u8],
        on_out: &mut impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<bool, String> {
        if self.ended {
            return Ok(true);
        }
        let mut out_buf = [0u8; 4096];
        let max_out = self.max_out;
        let total_out = &mut self.total_out;

        match &mut self.inner {
            InnerDecompressor::Flate(d) => {
                let mut pos = 0usize;
                while pos < chunk.len() {
                    let before_in = d.total_in();
                    let before_out = d.total_out();
                    let status = d
                        .decompress(&chunk[pos..], &mut out_buf, FlushDecompress::None)
                        .map_err(|e| format!("deflate error: {e}"))?;
                    let consumed = (d.total_in() - before_in) as usize;
                    let produced = (d.total_out() - before_out) as usize;
                    pos += consumed;
                    self.total_in += consumed as u64;

                    if Self::emit_chunk(total_out, max_out, &out_buf[..produced], on_out)? {
                        return Ok(true);
                    }
                    if status == Status::StreamEnd {
                        self.ended = true;
                        return Ok(true);
                    }
                    if consumed == 0 && produced == 0 {
                        break;
                    }
                }
            }
            InnerDecompressor::Gzip(gs) => {
                let mut pos = 0usize;
                while pos < chunk.len() {
                    match &mut gs.phase {
                        GzipPhase::Done => {
                            // Start next member if more bytes follow
                            gs.reset_member();
                        }
                        GzipPhase::HeaderFixed { buf, len } => {
                            let need = 10 - *len;
                            let take = need.min(chunk.len() - pos);
                            buf[*len..*len + take].copy_from_slice(&chunk[pos..pos + take]);
                            *len += take;
                            pos += take;
                            self.total_in += take as u64;
                            if *len == 10 {
                                if buf[0] != 0x1f || buf[1] != 0x8b {
                                    return Err("invalid gzip header magic".to_string());
                                }
                                if buf[2] != 8 {
                                    return Err("unsupported gzip compression method".to_string());
                                }
                                if (buf[3] & 0xe0) != 0 {
                                    return Err("invalid gzip header flags".to_string());
                                }
                                gs.flg = buf[3];
                                if (gs.flg & 0x02) != 0 {
                                    gs.hdr_crc.update(&buf[..]);
                                }
                                gs.advance_after_header_field(0);
                            }
                        }
                        GzipPhase::ExtraLen { buf, len } => {
                            let need = 2 - *len;
                            let take = need.min(chunk.len() - pos);
                            buf[*len..*len + take].copy_from_slice(&chunk[pos..pos + take]);
                            *len += take;
                            pos += take;
                            self.total_in += take as u64;
                            if *len == 2 {
                                if (gs.flg & 0x02) != 0 {
                                    gs.hdr_crc.update(&buf[..]);
                                }
                                let xlen = u16::from_le_bytes(*buf) as usize;
                                if xlen == 0 {
                                    gs.advance_after_header_field(1);
                                } else {
                                    gs.phase = GzipPhase::ExtraBytes { rem: xlen };
                                }
                            }
                        }
                        GzipPhase::ExtraBytes { rem } => {
                            let take = (*rem).min(chunk.len() - pos);
                            if (gs.flg & 0x02) != 0 {
                                gs.hdr_crc.update(&chunk[pos..pos + take]);
                            }
                            pos += take;
                            self.total_in += take as u64;
                            *rem -= take;
                            if *rem == 0 {
                                gs.advance_after_header_field(1);
                            }
                        }
                        GzipPhase::FName => {
                            let slice = &chunk[pos..];
                            if let Some(nul) = slice.iter().position(|&b| b == 0) {
                                if (gs.flg & 0x02) != 0 {
                                    gs.hdr_crc.update(&slice[..=nul]);
                                }
                                pos += nul + 1;
                                self.total_in += (nul + 1) as u64;
                                gs.advance_after_header_field(2);
                            } else {
                                if (gs.flg & 0x02) != 0 {
                                    gs.hdr_crc.update(slice);
                                }
                                self.total_in += slice.len() as u64;
                                pos = chunk.len();
                            }
                        }
                        GzipPhase::FComment => {
                            let slice = &chunk[pos..];
                            if let Some(nul) = slice.iter().position(|&b| b == 0) {
                                if (gs.flg & 0x02) != 0 {
                                    gs.hdr_crc.update(&slice[..=nul]);
                                }
                                pos += nul + 1;
                                self.total_in += (nul + 1) as u64;
                                gs.advance_after_header_field(3);
                            } else {
                                if (gs.flg & 0x02) != 0 {
                                    gs.hdr_crc.update(slice);
                                }
                                self.total_in += slice.len() as u64;
                                pos = chunk.len();
                            }
                        }
                        GzipPhase::FHcrc { buf, len } => {
                            let need = 2 - *len;
                            let take = need.min(chunk.len() - pos);
                            buf[*len..*len + take].copy_from_slice(&chunk[pos..pos + take]);
                            *len += take;
                            pos += take;
                            self.total_in += take as u64;
                            if *len == 2 {
                                let expected = u16::from_le_bytes(*buf);
                                let actual = (gs.hdr_crc.clone().finalize() & 0xffff) as u16;
                                if expected != actual {
                                    return Err("gzip header CRC mismatch".to_string());
                                }
                                gs.advance_after_header_field(4);
                            }
                        }
                        GzipPhase::Deflate => {
                            let before_in = gs.deflate.total_in();
                            let before_out = gs.deflate.total_out();
                            let status = gs
                                .deflate
                                .decompress(&chunk[pos..], &mut out_buf, FlushDecompress::None)
                                .map_err(|e| format!("gzip deflate error: {e}"))?;
                            let consumed = (gs.deflate.total_in() - before_in) as usize;
                            let produced = (gs.deflate.total_out() - before_out) as usize;
                            pos += consumed;
                            self.total_in += consumed as u64;

                            if produced > 0 {
                                gs.crc.update(&out_buf[..produced]);
                                gs.member_out = gs.member_out.wrapping_add(produced as u32);
                                if Self::emit_chunk(total_out, max_out, &out_buf[..produced], on_out)? {
                                    return Ok(true);
                                }
                            }
                            if status == Status::StreamEnd {
                                gs.phase = GzipPhase::Trailer { buf: [0; 8], len: 0 };
                            } else if consumed == 0 && produced == 0 {
                                break;
                            }
                        }
                        GzipPhase::Trailer { buf, len } => {
                            let need = 8 - *len;
                            let take = need.min(chunk.len() - pos);
                            buf[*len..*len + take].copy_from_slice(&chunk[pos..pos + take]);
                            *len += take;
                            pos += take;
                            self.total_in += take as u64;
                            if *len == 8 {
                                let expected_crc =
                                    u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
                                let expected_len =
                                    u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
                                let actual_crc = gs.crc.clone().finalize();
                                if expected_crc != actual_crc || expected_len != gs.member_out {
                                    return Err("gzip trailer CRC or length mismatch".to_string());
                                }
                                gs.phase = GzipPhase::Done;
                            }
                        }
                    }
                    if self.reject_padding_bomb
                        && self.total_in >= PADDING_BOMB_INPUT_THRESHOLD as u64
                        && *total_out == 0
                    {
                        return Err(
                            "padding bomb: 0 output bytes after 64 KB compressed input".to_string(),
                        );
                    }
                }
                // Do not mark `self.ended = true` when a gzip member completes inside `push`:
                // concatenated gzip members may start at the next byte in the same chunk or a
                // subsequent `push()` call; `finish()` marks EOF cleanly when `GzipPhase::Done`.
                self.ended = false;
            }
            InnerDecompressor::Brotli { state, finished } => {
                if *finished {
                    self.ended = true;
                    return Ok(true);
                }
                let mut avail_in = chunk.len();
                let mut in_off = 0usize;
                let mut brotli_total_out = 0usize;
                loop {
                    let mut avail_out = out_buf.len();
                    let mut out_off = 0usize;
                    let prev_in = in_off;
                    let res = BrotliDecompressStream(
                        &mut avail_in,
                        &mut in_off,
                        chunk,
                        &mut avail_out,
                        &mut out_off,
                        &mut out_buf,
                        &mut brotli_total_out,
                        state,
                    );
                    let consumed = in_off - prev_in;
                    self.total_in += consumed as u64;

                    if out_off > 0
                        && Self::emit_chunk(total_out, max_out, &out_buf[..out_off], on_out)?
                    {
                        return Ok(true);
                    }

                    if self.reject_padding_bomb
                        && self.total_in >= PADDING_BOMB_INPUT_THRESHOLD as u64
                        && *total_out == 0
                    {
                        return Err(
                            "padding bomb: 0 output bytes after 64 KB compressed input".to_string(),
                        );
                    }

                    match res {
                        BrotliResult::ResultSuccess => {
                            *finished = true;
                            self.ended = true;
                            return Ok(true);
                        }
                        BrotliResult::NeedsMoreOutput => continue,
                        BrotliResult::NeedsMoreInput => {
                            if avail_in == 0 {
                                break;
                            }
                            if consumed == 0 && out_off == 0 {
                                break;
                            }
                        }
                        BrotliResult::ResultFailure => {
                            return Err("invalid Brotli stream".to_string());
                        }
                    }
                }
            }
        }

        if self.reject_padding_bomb
            && self.total_in >= PADDING_BOMB_INPUT_THRESHOLD as u64
            && self.total_out == 0
        {
            return Err("padding bomb: 0 output bytes after 64 KB compressed input".to_string());
        }

        Ok(false)
    }

    /// Finish the stream when all input bytes have been pushed.
    pub fn finish(
        &mut self,
        on_out: &mut impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        if self.ended {
            return Ok(());
        }
        let mut out_buf = [0u8; 4096];
        let max_out = self.max_out;
        let total_out = &mut self.total_out;

        match &mut self.inner {
            InnerDecompressor::Flate(d) => {
                loop {
                    let before_out = d.total_out();
                    let status = d
                        .decompress(&[], &mut out_buf, FlushDecompress::Finish)
                        .map_err(|e| format!("unexpected end of deflate stream: {e}"))?;
                    let produced = (d.total_out() - before_out) as usize;
                    if Self::emit_chunk(total_out, max_out, &out_buf[..produced], on_out)? {
                        return Ok(());
                    }
                    if status == Status::StreamEnd {
                        self.ended = true;
                        return Ok(());
                    }
                    if produced == 0 {
                        return Err("unexpected end of deflate stream".to_string());
                    }
                }
            }
            InnerDecompressor::Gzip(gs) => match gs.phase {
                GzipPhase::Done => {
                    self.ended = true;
                    Ok(())
                }
                GzipPhase::Deflate => {
                    // Flush remaining deflate bytes if any; gzip still needs 8-byte trailer so reaching
                    // EOF inside Deflate is always truncated, though we still flush buffered output first.
                    let before_out = gs.deflate.total_out();
                    if let Ok(status) =
                        gs.deflate
                            .decompress(&[], &mut out_buf, FlushDecompress::Finish)
                    {
                        let produced = (gs.deflate.total_out() - before_out) as usize;
                        if produced > 0 {
                            gs.crc.update(&out_buf[..produced]);
                            gs.member_out = gs.member_out.wrapping_add(produced as u32);
                            let _ = Self::emit_chunk(
                                total_out,
                                max_out,
                                &out_buf[..produced],
                                on_out,
                            )?;
                        }
                        let _ = status;
                    }
                    Err("unexpected end of gzip stream".to_string())
                }
                _ => Err("unexpected end of gzip stream".to_string()),
            },
            InnerDecompressor::Brotli { state, finished } => {
                if *finished {
                    self.ended = true;
                    return Ok(());
                }
                // Check if Brotli has buffered output without needing more input
                let mut avail_in = 0usize;
                let mut in_off = 0usize;
                let mut brotli_total_out = 0usize;
                loop {
                    let mut avail_out = out_buf.len();
                    let mut out_off = 0usize;
                    let res = BrotliDecompressStream(
                        &mut avail_in,
                        &mut in_off,
                        &[],
                        &mut avail_out,
                        &mut out_off,
                        &mut out_buf,
                        &mut brotli_total_out,
                        state,
                    );
                    if out_off > 0
                        && Self::emit_chunk(total_out, max_out, &out_buf[..out_off], on_out)?
                    {
                        return Ok(());
                    }
                    match res {
                        BrotliResult::ResultSuccess => {
                            *finished = true;
                            self.ended = true;
                            return Ok(());
                        }
                        BrotliResult::NeedsMoreOutput => continue,
                        BrotliResult::NeedsMoreInput => {
                            return Err("unexpected end of Brotli stream".to_string());
                        }
                        BrotliResult::ResultFailure => {
                            return Err("invalid Brotli stream".to_string());
                        }
                    }
                }
            }
        }
    }
}

/// Exact parity with `src/upload-check.js:inflateStart`.
/// Decompresses the start of a gzip or Brotli stream and stops after `want` bytes of output.
pub fn inflate_start(
    input: &[u8],
    encoding: Encoding,
    want: usize,
    whole: bool,
) -> InflateStartResult {
    inflate_start_with_step(input, encoding, want, whole, 256)
}

pub fn inflate_start_with_step(
    input: &[u8],
    encoding: Encoding,
    want: usize,
    whole: bool,
    step: usize,
) -> InflateStartResult {
    let step = step.max(1);
    let mut out = Vec::with_capacity(want.min(65536));
    // For non-whole partial heads (like 64 KB padded gzip headers), don't turn 0-output into a syntax error;
    // return bytes=[] + ended=false + error=None so `nonWebUpload` reports "decompress to nothing".
    // When `whole == true`, reject padding bombs as a hard error.
    let mut dec = StreamInflate::with_options(encoding.into(), Some(want as u64), whole);
    let mut err: Option<String> = None;

    for chunk in input.chunks(step) {
        match dec.push(chunk, &mut |b| {
            out.extend_from_slice(b);
            Ok(())
        }) {
            Ok(stopped) => {
                if out.len() >= want {
                    return InflateStartResult {
                        bytes: out,
                        full: true,
                        ended: false,
                        error: None,
                    };
                }
                if stopped && dec.is_ended() {
                    break;
                }
            }
            Err(e) => {
                err = Some(e);
                break;
            }
        }
    }

    if err.is_none() && whole && !dec.is_ended() && out.len() < want {
        if let Err(e) = dec.finish(&mut |b| {
            out.extend_from_slice(b);
            Ok(())
        }) {
            err = Some(e);
        }
    }

    let ended = if err.is_some() { false } else { dec.is_ended() };
    let full = out.len() >= want;
    InflateStartResult {
        bytes: out,
        full,
        ended,
        error: err,
    }
}

/// Strict bounded decompression with padding-bomb protection (`0` output after `64 KB` compressed input -> `Err`).
pub fn inflate_bounded(input: &[u8], kind: InflateKind, cap: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut dec = StreamInflate::with_options(kind, Some((cap + 1) as u64), true);
    for chunk in input.chunks(16384) {
        let stopped = dec.push(chunk, &mut |b| {
            out.extend_from_slice(b);
            Ok(())
        })?;
        if out.len() > cap {
            return Err(format!("decompressed output exceeds cap of {cap} bytes"));
        }
        if stopped && dec.is_ended() {
            break;
        }
    }
    if !dec.is_ended() {
        dec.finish(&mut |b| {
            out.extend_from_slice(b);
            Ok(())
        })?;
    }
    if out.len() > cap {
        return Err(format!("decompressed output exceeds cap of {cap} bytes"));
    }
    Ok(out)
}

/// Exact parity with `src/upload-check.js:inflateText`.
/// Returns `None` when the data is not valid, or when it decompresses to more than `cap` bytes.
pub fn inflate_text(bytes: &[u8], encoding: Encoding, cap: usize) -> Option<String> {
    let r = inflate_start_with_step(bytes, encoding, cap + 1, true, 16_384);
    if r.error.is_some() || r.bytes.len() > cap {
        return None;
    }
    Some(String::from_utf8_lossy(&r.bytes).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::magic::non_web_upload;
    use flate2::write::GzEncoder;
    use flate2::{Compression, GzBuilder};
    use std::io::Write;

    fn gzip_with_fname(fname: &str, data: &[u8]) -> Vec<u8> {
        let mut enc = GzBuilder::new()
            .filename(fname)
            .write(Vec::new(), Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn multi_member_gzip_across_exact_256_byte_chunk_boundary_catches_mz() {
        // Base empty gzip with empty FNAME: 10 fixed + 1 NUL + 2 deflate + 8 trailer = 21 bytes.
        // Adding 235 'a' bytes in FNAME yields an exact 256-byte first gzip member.
        let fname = "a".repeat(235);
        let member1 = gzip_with_fname(&fname, &[]);
        assert_eq!(
            member1.len(),
            256,
            "member 1 must end on an exact 256-byte chunk boundary"
        );

        let mut member2_enc = GzEncoder::new(Vec::new(), Compression::default());
        member2_enc.write_all(b"MZ\x90\x00\x03\x00\x00\x00").unwrap();
        let member2 = member2_enc.finish().unwrap();

        let mut multi = Vec::with_capacity(member1.len() + member2.len());
        multi.extend_from_slice(&member1);
        multi.extend_from_slice(&member2);

        let res = inflate_start_with_step(&multi, Encoding::Gzip, 512, true, 256);
        assert_eq!(res.error, None);
        assert!(res.ended);
        assert_eq!(res.bytes, b"MZ\x90\x00\x03\x00\x00\x00");

        let partial = inflate_start_with_step(&multi, Encoding::Gzip, 512, false, 256);
        assert_eq!(partial.error, None);
        assert_eq!(partial.bytes, b"MZ\x90\x00\x03\x00\x00\x00");

        let detected = non_web_upload(&multi, "Build/Web.data.gz", true)
            .expect("non_web_upload must catch MZ in member 2");
        assert!(
            detected.contains("Windows program") && detected.contains("compressed with gzip"),
            "unexpected reason: {detected}"
        );

        // Also verify non-empty member 1 ending at byte 256 + non-empty member 2
        let m1_base = gzip_with_fname("", b"hello ");
        let pad_len = 256 - m1_base.len();
        let m1 = gzip_with_fname(&"b".repeat(pad_len), b"hello ");
        assert_eq!(m1.len(), 256);
        let m2 = gzip_with_fname("", b"world!");
        let mut combined = m1;
        combined.extend_from_slice(&m2);
        let res2 = inflate_start_with_step(&combined, Encoding::Gzip, 512, true, 256);
        assert_eq!(res2.error, None);
        assert!(res2.ended);
        assert_eq!(res2.bytes, b"hello world!");
    }
}

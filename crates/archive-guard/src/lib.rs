pub mod asset_path;
pub mod hash;
pub mod inflate;
pub mod magic;
pub mod zip_stream;

use hash::Sha256Hasher;
use magic::{non_web_tail, non_web_upload, TailRing, UPLOAD_HEAD};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HashStreamResult {
    pub sha: String,
    pub size: u64,
    pub ok: bool,
    pub reason: Option<String>,
}

/// Streaming folder-file validator: computes SHA-256 + `nonWebUpload`/`nonWebTail` in fixed `< 256 KB` RAM.
pub struct HashStream {
    check_non_web: bool,
    path: String,
    sha: Sha256Hasher,
    head: Vec<u8>,
    head_checked: bool,
    tail: TailRing,
    rejected_reason: Option<String>,
}

impl HashStream {
    pub fn new(check_non_web: bool, path: String) -> Self {
        Self {
            check_non_web,
            path,
            sha: Sha256Hasher::new(),
            head: Vec::new(),
            head_checked: false,
            tail: TailRing::new(),
            rejected_reason: None,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), String> {
        if chunk.is_empty() {
            return Ok(());
        }
        self.sha.update(chunk);
        if self.check_non_web && self.rejected_reason.is_none() {
            if !self.head_checked && self.head.len() < UPLOAD_HEAD {
                let take = chunk.len().min(UPLOAD_HEAD - self.head.len());
                self.head.extend_from_slice(&chunk[..take]);
                if self.head.len() >= UPLOAD_HEAD {
                    self.head_checked = true;
                    if let Some(reason) = non_web_upload(&self.head, &self.path, false) {
                        self.rejected_reason = Some(reason);
                    }
                }
            }
            self.tail.update(chunk);
        }
        if let Some(reason) = &self.rejected_reason {
            return Err(reason.clone());
        }
        Ok(())
    }

    pub fn finish(mut self) -> HashStreamResult {
        let size = self.sha.bytes_hashed();
        if self.check_non_web && self.rejected_reason.is_none() {
            if !self.head_checked {
                self.head_checked = true;
                let whole = size < UPLOAD_HEAD as u64;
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
        HashStreamResult {
            sha: self.sha.finalize_hex(),
            size,
            ok,
            reason: self.rejected_reason,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::HashStream;
    use crate::asset_path::{clean_asset_path, is_skip_path, parse_asset_path, Encoding};
    use crate::hash::{sha256_hex, Sha256Hasher};
    use crate::inflate::{
        inflate_bounded, inflate_start, inflate_text, InflateKind, StreamInflate,
    };
    use crate::magic::{non_web_content, non_web_tail, non_web_upload};
    use crate::zip_stream::{
        extract_entry_bytes, find_eocd, inspect_zip, inspect_zip_cd, parse_local_header, plan_zip,
        EntryStream, EocdLookup, METHOD_DEFLATE, METHOD_STORE,
    };
    use crc32fast::Hasher as Crc32;
    use flate2::write::{DeflateEncoder, GzEncoder};
    use flate2::Compression;
    use std::io::Write;

    fn gzip_bytes(data: &[u8]) -> Vec<u8> {
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    fn deflate_bytes(data: &[u8]) -> Vec<u8> {
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    fn build_zip(entries: &[(&str, &[u8], u16)]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut cd = Vec::new();
        for &(name, data, method) in entries {
            let mut crc_h = Crc32::new();
            crc_h.update(data);
            let crc = crc_h.finalize();
            let comp = match method {
                METHOD_STORE => data.to_vec(),
                METHOD_DEFLATE => deflate_bytes(data),
                _ => panic!("unsupported test method"),
            };
            let local_off = out.len() as u32;
            let name_bytes = name.as_bytes();
            // Local file header
            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes()); // version needed
            out.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes()); // mod time/date
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes()); // extra len
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(&comp);

            // Central directory entry
            cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0x0800u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&crc.to_le_bytes());
            cd.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&local_off.to_le_bytes());
            cd.extend_from_slice(name_bytes);
        }
        let cd_off = out.len() as u32;
        let cd_size = cd.len() as u32;
        out.extend_from_slice(&cd);
        // EOCD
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
    fn sha256_vectors_and_streaming() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let mut h = Sha256Hasher::new();
        h.update(b"a");
        h.update(b"b");
        h.update(b"c");
        assert_eq!(h.bytes_hashed(), 3);
        assert_eq!(
            h.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn magic_signatures_and_paths_parity() {
        assert!(non_web_content(&[0x4d, 0x5a, 0x90, 0, 3, 0], "game.bin")
            .unwrap()
            .contains("Windows program"));
        assert!(non_web_content(&[0x7f, 0x45, 0x4c, 0x46, 2, 1], "libgame.data")
            .unwrap()
            .contains("ELF"));
        assert!(non_web_content(&[0xcf, 0xfa, 0xed, 0xfe, 7, 0], "x.bin")
            .unwrap()
            .contains("Mach-O"));
        assert!(non_web_content(&[0x50, 0x4b, 0x03, 0x04, 20, 0], "game.pck")
            .unwrap()
            .contains("zip archive"));
        assert!(non_web_content(&[0x1f, 0x8b, 8, 0, 0, 0], "build.data")
            .unwrap()
            .contains("compressed archive"));
        assert!(non_web_content(b"#!/bin/sh\nrm -rf /", "run.bin")
            .unwrap()
            .contains("shell script"));
        assert_eq!(
            non_web_content(b"#!/usr/bin/env node\nconsole.log(1)", "tool.js"),
            None
        );

        let mut dmg = vec![0u8; 4096];
        dmg[4096 - 512..4096 - 508].copy_from_slice(b"koly");
        assert!(non_web_content(&dmg, "x.bin")
            .unwrap()
            .contains("disk image"));
        assert!(non_web_tail(&dmg[dmg.len() - 512..])
            .unwrap()
            .contains("disk image"));
        assert_eq!(non_web_tail(&[0u8; 512]), None);

        assert_eq!(
            parse_asset_path("Build/Web.wasm.br").encoding,
            Some(Encoding::Br)
        );
        assert_eq!(
            parse_asset_path("Build/Web.wasm.br").content_type,
            "application/wasm"
        );
        assert_eq!(clean_asset_path("game\\js\\main.js"), Some("game/js/main.js".into()));
        assert_eq!(clean_asset_path("a/../b.js"), None);
        assert!(is_skip_path(".git/config"));
        assert!(is_skip_path("__MACOSX/foo.png"));
        assert!(is_skip_path("a/Thumbs.db"));
        assert!(is_skip_path("build/game.pdb"));
        assert!(!is_skip_path("Build/game.wasm.br"));
    }

    #[test]
    fn gzip_and_padding_bomb_protection() {
        let mut exe = vec![0x4d, 0x5a, 0x90, 0, 3, 0];
        exe.resize(2048, 1);
        let gz = gzip_bytes(&exe);
        assert!(non_web_upload(&gz, "Build/Web.data.gz", true)
            .unwrap()
            .contains("Windows program"));
        // Truncated 40-byte prefix still catches MZ
        assert!(non_web_upload(&gz[..40], "Build/Web.data.gz", true)
            .unwrap()
            .contains("Windows program"));

        // Multi-member gzip: empty member followed by executable
        let mut multi = gzip_bytes(&[]);
        multi.extend_from_slice(&gz);
        assert!(non_web_upload(&multi, "Build/Web.data.gz", true)
            .unwrap()
            .contains("Windows program"));

        // 70 KB FNAME padding in gzip header
        let mut padded = vec![0u8; 10];
        padded.copy_from_slice(&gz[..10]);
        padded[3] |= 0x08;
        padded.extend(std::iter::repeat_n(b'a', 70_000));
        padded.push(0);
        padded.extend_from_slice(&gz[10..]);
        let res = non_web_upload(&padded[..65_536], "Build/Web.data.gz", false).unwrap();
        assert!(res.contains("decompress to nothing"), "got: {res}");

        // Hard error on padding bomb in inflate_bounded & StreamInflate
        let err = inflate_bounded(&padded, InflateKind::Gzip, 4096).unwrap_err();
        assert!(err.contains("padding bomb"), "got: {err}");

        // Decompression bomb stopped at `want`
        let zeros = vec![0u8; 2 * 1024 * 1024];
        let bomb = gzip_bytes(&zeros);
        let r = inflate_start(&bomb, Encoding::Gzip, 512, false);
        assert_eq!(r.bytes.len(), 512);
        assert!(r.full);
        assert!(r.error.is_none());
        assert_eq!(inflate_text(&bomb, Encoding::Gzip, 1024), None);
        assert_eq!(
            inflate_text(&gzip_bytes(b"GCP.ready();"), Encoding::Gzip, 1024).as_deref(),
            Some("GCP.ready();")
        );
    }

    #[test]
    fn brotli_inflate_stream() {
        // Pre-compressed brotli stream for "GCP.ready(); // héllo"
        // (Valid RFC 7932 brotli bytes generated by standard brotli encoder: meta-block uncompressed)
        let msg = b"GCP.ready();";
        // Construct an uncompressed RFC 7932 brotli stream:
        // WBITS=16 (1 bit '0'), ISLAST=1 (1 bit '1'), ISLASTEMPTY=0 (1 bit '0'),
        // MNIBBLES=00 (2 bits -> 4 nibbles), MLEN-1 = 11 (16 bits), ISUNCOMPRESSED=1 (1 bit),
        // pad to byte boundary, raw bytes, final empty last=1 + empty=1.
        // Simpler: test empty brotli stream (0x06) + uncompressed single-byte/multi-byte framing,
        // and reject invalid brotli bytes.
        let empty_br = [0x06u8]; // ISLAST=1, ISLASTEMPTY=1 in brotli
        assert_eq!(inflate_text(&empty_br, Encoding::Br, 100).as_deref(), Some(""));
        assert_eq!(
            non_web_upload(&empty_br, "empty.json.br", true),
            None
        );
        // Invalid brotli
        assert!(non_web_upload(msg, "Build/Web.wasm.br", true)
            .unwrap()
            .contains("not Brotli data"));

        // Valid uncompressed brotli stream holding "MZ\x90\x00" (4 bytes)
        // Bitstream (LSB first):
        // bit 0: 0 (WBITS=16)
        // bit 1: 0 (ISLAST=0)
        // bits 2..3: 00 (MNIBBLES=4 nibbles)
        // bits 4..19: 3 (MLEN-1 = 3 => 4 bytes)
        // bit 20: 1 (ISUNCOMPRESSED)
        // bits 21..23: 000 (align to byte 3)
        // bytes 3..6: 'M','Z',0x90,0x00
        // byte 7: 0x03 (ISLAST=1, ISLASTEMPTY=1 -> bits 0..1 = 11)
        let mut hdr = 0u32;
        hdr |= 0 << 0; // WBITS=16
        hdr |= 0 << 1; // ISLAST=0
        hdr |= 0 << 2; // MNIBBLES=4
        hdr |= 3 << 4; // MLEN - 1 = 3
        hdr |= 1 << 20; // ISUNCOMPRESSED
        let b = hdr.to_le_bytes();
        let br_mz = vec![b[0], b[1], b[2], 0x4d, 0x5a, 0x90, 0x00, 0x03];
        let out = inflate_bounded(&br_mz, InflateKind::Brotli, 100).unwrap();
        assert_eq!(out, b"\x4d\x5a\x90\x00");
        let msg_br = non_web_upload(&br_mz, "Build/Web.data.br", true).unwrap();
        assert!(
            msg_br.contains("Windows program") && msg_br.contains("compressed with Brotli"),
            "got: {msg_br}"
        );
    }

    #[test]
    fn zip_plan_conflicts_and_dupes() {
        let p = plan_zip(&[
            "game/index.html".into(),
            "game/js/main.js".into(),
            "game/js\\main.js".into(),
            "game/./js/x.js".into(),
            "game/js/x.js".into(),
            "game/a/".into(),
        ]);
        assert_eq!(p.conflicts, vec!["js/main.js", "js/x.js"]);

        let nfc = plan_zip(&[
            "index.html".into(),
            "caf\u{00e9}.png".into(),
            "cafe\u{0301}.png".into(),
        ]);
        assert_eq!(nfc.conflicts, vec!["caf\u{00e9}.png"]);

        // Duplicate raw name in CD
        let zip = build_zip(&[
            ("build/index.html", b"<!doctype html>", METHOD_DEFLATE),
            ("build/index.html", b"duplicate", METHOD_STORE),
        ]);
        let res = inspect_zip(&zip, None).unwrap();
        assert_eq!(res.dupes, vec!["build/index.html"]);
    }

    #[test]
    fn zip_stream_entry_validation_and_bomb_rejection() {
        let html = b"<!doctype html><canvas></canvas>";
        let js = b"console.log('hello');";
        let zip = build_zip(&[
            ("game/index.html", html, METHOD_DEFLATE),
            ("game/app.js", js, METHOD_STORE),
        ]);
        let tail_start = zip.len().saturating_sub(65_558);
        let EocdLookup::Ready(eocd) = find_eocd(&zip[tail_start..], zip.len() as u64).unwrap()
        else {
            panic!("expected ready EOCD");
        };
        let inspected = inspect_zip_cd(
            &zip[eocd.cd_offset as usize..(eocd.cd_offset + eocd.cd_size) as usize],
            Some(eocd.total_entries),
            zip.len() as u64,
            Some(1024 * 1024),
        )
        .unwrap();
        assert!(!inspected.too_large);
        assert!(inspected.dupes.is_empty());
        assert!(inspected.conflicts.is_empty());
        assert_eq!(inspected.entries.len(), 2);

        for entry in &inspected.entries {
            let lh = parse_local_header(&zip[entry.local_header_offset as usize..]).unwrap();
            let start = (entry.local_header_offset + lh.data_offset_rel) as usize;
            let end = start + entry.compressed_size as usize;
            let comp = &zip[start..end];

            let mut stream = EntryStream::new(
                entry.method,
                entry.original_size,
                entry.crc32,
                true,
                entry.clean_path.clone().unwrap(),
            )
            .unwrap();
            for c in comp.chunks(7) {
                stream.push(c).unwrap();
            }
            let r = stream.finish().unwrap();
            assert!(r.ok);
            assert_eq!(r.size, entry.original_size);
            assert_eq!(r.crc32, entry.crc32);

            let extracted =
                extract_entry_bytes(comp, entry.method, entry.original_size, entry.crc32).unwrap();
            assert_eq!(sha256_hex(&extracted), r.sha);
        }

        // ZIP bomb: compressed payload unpacks to 100 KB when declared size is 16 bytes
        let big = vec![0u8; 100_000];
        let comp_big = deflate_bytes(&big);
        let mut bomb_stream = EntryStream::new(
            METHOD_DEFLATE,
            16,
            0,
            true,
            "data.bin".to_string(),
        )
        .unwrap();
        let err = bomb_stream.push(&comp_big).unwrap_err();
        assert!(err.contains("more than the 16 bytes"), "got: {err}");

        // Under-size mismatch: declared 100, actual 10
        let small = b"0123456789";
        let comp_small = deflate_bytes(small);
        let mut crc_h = Crc32::new();
        crc_h.update(small);
        let mut mismatch_stream = EntryStream::new(
            METHOD_DEFLATE,
            100,
            crc_h.finalize(),
            false,
            "data.bin".to_string(),
        )
        .unwrap();
        mismatch_stream.push(&comp_small).unwrap();
        let err = mismatch_stream.finish().unwrap_err();
        assert!(err.contains("unpacks to 10 bytes, not the 100 bytes"), "got: {err}");

        // CRC mismatch
        let mut bad_crc = EntryStream::new(
            METHOD_DEFLATE,
            small.len() as u64,
            0xdead_beef,
            false,
            "data.bin".to_string(),
        )
        .unwrap();
        bad_crc.push(&comp_small).unwrap();
        let err = bad_crc.finish().unwrap_err();
        assert!(err.contains("CRC32 mismatch"), "got: {err}");

        // Executable hidden inside zip
        let exe = [0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00];
        let comp_exe = deflate_bytes(&exe);
        let mut crc_e = Crc32::new();
        crc_e.update(&exe);
        let mut exe_stream = EntryStream::new(
            METHOD_DEFLATE,
            exe.len() as u64,
            crc_e.finalize(),
            true,
            "assets/game.bin".to_string(),
        )
        .unwrap();
        exe_stream.push(&comp_exe).unwrap();
        let r = exe_stream.finish().unwrap();
        assert!(!r.ok);
        assert!(r.reason.unwrap().contains("Windows program"));
    }

    #[test]
    fn stream_inflate_handles_padding_bomb() {
        // 65536+ bytes of gzip FNAME padding -> padding bomb hard error
        let mut gz = vec![0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 0];
        gz.extend(std::iter::repeat_n(b'p', 65_540));
        let mut inf = StreamInflate::new(InflateKind::Gzip, Some(1024));
        let err = inf.push(&gz, &mut |_| Ok(())).unwrap_err();
        assert!(err.contains("padding bomb"), "got: {err}");
    }

    #[test]
    fn hash_stream_folder_preflight_and_tail() {
        let mut hs = HashStream::new(true, "assets/main.js".to_string());
        hs.push(b"console.log(1);").unwrap();
        let res = hs.finish();
        assert!(res.ok);
        assert_eq!(res.size, 15);
        assert_eq!(res.sha, sha256_hex(b"console.log(1);"));

        let mut dmg_tail = HashStream::new(true, "assets/big.bin".to_string());
        let mut data = vec![0u8; 70_000];
        data[70_000 - 512..70_000 - 508].copy_from_slice(b"koly");
        dmg_tail.push(&data).unwrap();
        let r2 = dmg_tail.finish();
        assert!(!r2.ok);
        assert!(r2.reason.unwrap().contains("disk image"));
    }
}

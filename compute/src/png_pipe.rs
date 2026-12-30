use serde::{Deserialize, Serialize};
use std::io::Cursor;

const MAX_DIM: u32 = 16_384;
const MAX_DECODE_BYTES: usize = 128 * 1024 * 1024;
const COLOR_HIST_SIZE: usize = 32_768;

pub struct Scratch {
    pub raw_frame: Vec<u8>,
    pub px_a: Vec<u8>,
    pub px_b: Vec<u8>,
    pub luma_a: Vec<u8>,
    pub luma_b: Vec<u8>,
    pub color_counts: Vec<u32>,
    pub means_pool: Vec<Vec<f64>>,
    pub cell_n: Vec<u32>,
}

impl Scratch {
    pub fn new() -> Self {
        Self {
            raw_frame: Vec::new(),
            px_a: Vec::new(),
            px_b: Vec::new(),
            luma_a: Vec::new(),
            luma_b: Vec::new(),
            color_counts: vec![0; COLOR_HIST_SIZE],
            means_pool: Vec::new(),
            cell_n: Vec::new(),
        }
    }
}

#[derive(Clone, Copy)]
pub struct ImgRef<'a> {
    pub w: usize,
    pub h: usize,
    pub bpp: usize,
    pub stride: usize,
    pub px: &'a [u8],
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ImageMetrics {
    pub w: usize,
    pub h: usize,
    pub detail: f64,
    pub flat: f64,
    pub range: u32,
    pub hues: u32,
    pub sat: f64,
    pub edges: f64,
    pub lum: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PngStats {
    pub w: usize,
    pub h: usize,
    pub ok: bool,
    pub top: f64,
    pub other: usize,
    pub colors: usize,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LookOf {
    pub dhash: String,
    pub palette: Vec<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ImageSize {
    pub width: u32,
    pub height: u32,
    #[serde(rename = "type")]
    pub kind: &'static str,
}

#[derive(Debug, Deserialize)]
struct AnalyzeHeader {
    #[serde(default = "default_mode")]
    mode: String,
    #[serde(default)]
    strict_8bit_rgb_rgba: bool,
}

fn default_mode() -> String {
    "all".to_string()
}

#[derive(Debug, Serialize)]
struct AnalyzeResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    metrics: Option<ImageMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stats: Option<PngStats>,
    #[serde(skip_serializing_if = "Option::is_none")]
    look: Option<LookOf>,
}

#[derive(Debug, Serialize)]
struct MotionResponse {
    #[serde(rename = "motionBetween")]
    motion_between: f64,
    #[serde(rename = "pixelChange")]
    pixel_change: f64,
}

#[derive(Debug, Deserialize)]
struct ProbesHeader {
    mode: String,
    #[serde(default = "default_cell")]
    cell: usize,
    #[serde(default = "default_moved")]
    moved: f64,
    #[serde(default = "default_same")]
    same: f64,
    #[serde(default = "default_differ")]
    differ: f64,
    #[serde(default, rename = "asCount")]
    as_count: usize,
    lengths: Vec<u32>,
}

fn default_cell() -> usize {
    24
}
fn default_moved() -> f64 {
    8.0
}
fn default_same() -> f64 {
    6.0
}
fn default_differ() -> f64 {
    18.0
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct NoveltyResult {
    pub idle: usize,
    pub idle2: usize,
    pub input: usize,
    pub inputs: Vec<usize>,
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

#[derive(Debug)]
enum DecodeOutcome {
    Decoded { w: usize, h: usize, bpp: usize },
    StrictRejected,
}

fn is_8bit_rgb_or_rgba_ihdr(png_bytes: &[u8]) -> Option<bool> {
    if png_bytes.len() < 26 {
        return None;
    }
    if &png_bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &png_bytes[12..16] != b"IHDR" {
        return None;
    }
    let depth = png_bytes[24];
    let ctype = png_bytes[25];
    Some(depth == 8 && (ctype == 2 || ctype == 6))
}

/// Decode a PNG into `out_px` (using `raw_frame` as scratch).
/// Supports full PNG spec (1/2/4/8/16-bit, Grayscale/GA/RGB/RGBA/Indexed PLTE+tRNS, Adam7).
fn decode_png_into(
    png_bytes: &[u8],
    strict_8bit_rgb_rgba: bool,
    raw_frame: &mut Vec<u8>,
    out_px: &mut Vec<u8>,
) -> Result<DecodeOutcome, String> {
    if png_bytes.len() < 26 || &png_bytes[0..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("invalid PNG signature".to_string());
    }
    if strict_8bit_rgb_rgba {
        if let Some(false) = is_8bit_rgb_or_rgba_ihdr(png_bytes) {
            return Ok(DecodeOutcome::StrictRejected);
        }
    }

    let limits = png::Limits {
        bytes: MAX_DECODE_BYTES,
    };
    let mut decoder = png::Decoder::new_with_limits(Cursor::new(png_bytes), limits);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("PNG header error: {e}"))?;

    let (w, h) = {
        let info = reader.info();
        (info.width, info.height)
    };
    if w == 0 || h == 0 || w > MAX_DIM || h > MAX_DIM {
        return Err(format!("invalid PNG dimensions: {w}x{h}"));
    }

    let out_buf_size = reader.output_buffer_size();
    if out_buf_size > MAX_DECODE_BYTES {
        return Err(format!("PNG decoded size {out_buf_size} exceeds limit"));
    }
    raw_frame.resize(out_buf_size, 0);
    let out_info = reader
        .next_frame(raw_frame)
        .map_err(|e| format!("PNG decode error: {e}"))?;

    let w = out_info.width as usize;
    let h = out_info.height as usize;
    let n_px = w
        .checked_mul(h)
        .ok_or_else(|| "PNG pixel count overflow".to_string())?;
    let src = &raw_frame[..out_info.buffer_size()];

    let bpp = match out_info.color_type {
        png::ColorType::Rgb => {
            let need = n_px * 3;
            if src.len() < need {
                return Err("truncated RGB frame".to_string());
            }
            out_px.clear();
            out_px.extend_from_slice(&src[..need]);
            3
        }
        png::ColorType::Rgba => {
            let need = n_px * 4;
            if src.len() < need {
                return Err("truncated RGBA frame".to_string());
            }
            out_px.clear();
            out_px.extend_from_slice(&src[..need]);
            4
        }
        png::ColorType::Grayscale => {
            if src.len() < n_px {
                return Err("truncated Grayscale frame".to_string());
            }
            out_px.resize(n_px * 3, 0);
            for (i, &v) in src[..n_px].iter().enumerate() {
                let dst = i * 3;
                out_px[dst] = v;
                out_px[dst + 1] = v;
                out_px[dst + 2] = v;
            }
            3
        }
        png::ColorType::GrayscaleAlpha => {
            if src.len() < n_px * 2 {
                return Err("truncated GrayscaleAlpha frame".to_string());
            }
            out_px.resize(n_px * 4, 0);
            for i in 0..n_px {
                let v = src[i * 2];
                let a = src[i * 2 + 1];
                let dst = i * 4;
                out_px[dst] = v;
                out_px[dst + 1] = v;
                out_px[dst + 2] = v;
                out_px[dst + 3] = a;
            }
            4
        }
        png::ColorType::Indexed => {
            return Err("unexpected unexpanded Indexed PNG".to_string());
        }
    };

    Ok(DecodeOutcome::Decoded { w, h, bpp })
}

/// Compute luma plane `(r*77 + g*150 + b*29) >> 8` matching `craft-review.js`.
pub fn fill_luma(img: ImgRef<'_>, luma: &mut Vec<u8>) {
    let n = img.w * img.h;
    luma.resize(n, 0);
    if n == 0 {
        return;
    }

    #[cfg(target_arch = "wasm32")]
    {
        if img.bpp == 4 && img.stride == img.w * 4 {
            unsafe { fill_luma_rgba_simd(img.px, luma) };
            return;
        }
    }

    if img.stride == img.w * img.bpp {
        let mut idx = 0;
        for chunk in img.px[..n * img.bpp].chunks_exact(img.bpp) {
            luma[idx] = ((chunk[0] as u32 * 77 + chunk[1] as u32 * 150 + chunk[2] as u32 * 29) >> 8)
                as u8;
            idx += 1;
        }
    } else {
        for y in 0..img.h {
            let row = y * img.stride;
            let dst = y * img.w;
            for x in 0..img.w {
                let i = row + x * img.bpp;
                luma[dst + x] = ((img.px[i] as u32 * 77
                    + img.px[i + 1] as u32 * 150
                    + img.px[i + 2] as u32 * 29)
                    >> 8) as u8;
            }
        }
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn fill_luma_rgba_simd(px: &[u8], luma: &mut [u8]) {
    use core::arch::wasm32::*;
    let n = luma.len();
    assert!(px.len() >= n * 4);
    let mut i = 0;
    let c_rb = i16x8(77, 29, 77, 29, 77, 29, 77, 29);
    let c_ga = i16x8(150, 0, 150, 0, 150, 0, 150, 0);
    let mask_lo = i32x4_splat(0x00ff_00ff);
    while i + 4 <= n {
        let p = v128_load(px.as_ptr().add(i * 4) as *const v128);
        // Little-endian [R, G, B, A] u32 = 0xAA_BB_GG_RR:
        // rb holds [R0, B0, R1, B1, R2, B2, R3, B3] as i16x8
        let rb = v128_and(p, mask_lo);
        // ga holds [G0, A0, G1, A1, G2, A2, G3, A3] as i16x8
        let ga = v128_and(u32x4_shr(p, 8), mask_lo);
        let rb_dot = i32x4_dot_i16x8(rb, c_rb);
        let ga_dot = i32x4_dot_i16x8(ga, c_ga);
        let y32 = u32x4_shr(i32x4_add(rb_dot, ga_dot), 8);
        luma[i] = u32x4_extract_lane::<0>(y32) as u8;
        luma[i + 1] = u32x4_extract_lane::<1>(y32) as u8;
        luma[i + 2] = u32x4_extract_lane::<2>(y32) as u8;
        luma[i + 3] = u32x4_extract_lane::<3>(y32) as u8;
        i += 4;
    }
    while i < n {
        let p = i * 4;
        luma[i] = ((px[p] as u32 * 77 + px[p + 1] as u32 * 150 + px[p + 2] as u32 * 29) >> 8) as u8;
        i += 1;
    }
}

/// Exact `craft-review.js` `imageMetrics(img)` math.
pub fn compute_image_metrics(img: ImgRef<'_>, luma: &mut Vec<u8>) -> ImageMetrics {
    fill_luma(img, luma);
    let w = img.w;
    let h = img.h;
    let n = w * h;

    let mut hist = [0u32; 256];
    for &v in &luma[..n] {
        hist[v as usize] += 1;
    }
    let pct = |q: f64| -> u32 {
        let target = (n as f64) * q;
        let mut acc: u32 = 0;
        for (v, &c) in hist.iter().enumerate() {
            acc += c;
            if (acc as f64) >= target {
                return v as u32;
            }
        }
        255
    };
    let range = pct(0.95).saturating_sub(pct(0.05));

    let mut flat = 0u32;
    let mut detail = 0u32;
    let mut blocks = 0u32;

    let mut by = 0usize;
    while by + 8 <= h {
        let mut bx = 0usize;
        while bx + 8 <= w {
            let (s, s2) = block8x8_sums(&luma[..n], w, bx, by);
            let mean = (s as f64) / 64.0;
            let var = ((s2 as f64) / 64.0 - mean * mean).max(0.0);
            let sd = var.sqrt();
            blocks += 1;
            if sd < 1.1 {
                flat += 1;
            } else if sd >= 5.0 {
                detail += 1;
            }
            bx += 8;
        }
        by += 8;
    }

    let mut hue = [0f64; 12];
    let mut sat_sum = 0.0f64;
    let mut coloured = 0usize;
    let mut y = 0usize;
    while y < h {
        let row = y * img.stride;
        let mut x = 0usize;
        while x < w {
            let i = row + x * img.bpp;
            let r = img.px[i] as f64;
            let g = img.px[i + 1] as f64;
            let b = img.px[i + 2] as f64;
            let mx = r.max(g).max(b);
            let mn = r.min(g).min(b);
            let d = mx - mn;
            let sat = if mx != 0.0 { d / mx } else { 0.0 };
            sat_sum += sat;
            if sat > 0.18 && mx > 40.0 {
                let mut hh = if d == 0.0 {
                    0.0
                } else if mx == r {
                    ((g - b) / d) % 6.0
                } else if mx == g {
                    (b - r) / d + 2.0
                } else {
                    (r - g) / d + 4.0
                };
                if hh < 0.0 {
                    hh += 6.0;
                }
                let idx = ((hh * 2.0).floor() as usize).min(11);
                hue[idx] += 1.0;
                coloured += 1;
            }
            x += 2;
        }
        y += 2;
    }
    let mut hues = 0u32;
    if (coloured as f64) > (n as f64 / 4.0) * 0.03 {
        let cf = coloured as f64;
        for &hc in &hue {
            if hc / cf >= 0.03 {
                hues += 1;
            }
        }
    }

    let (sharp, lum_sum) = edge_and_lum_sums(&luma[..n], w, h);
    let inner_n = if w > 1 && h > 1 {
        ((w - 1) * (h - 1)) as f64
    } else {
        1.0
    };
    let blocks_f = if blocks > 0 { blocks as f64 } else { 1.0 };
    let quarter_n = if n > 0 { (n as f64) / 4.0 } else { 1.0 };

    ImageMetrics {
        w,
        h,
        detail: (detail as f64) / blocks_f,
        flat: (flat as f64) / blocks_f,
        range,
        hues,
        sat: sat_sum / quarter_n,
        edges: (sharp as f64) / inner_n,
        lum: (lum_sum as f64) / inner_n,
    }
}

#[inline]
fn block8x8_sums(luma: &[u8], w: usize, bx: usize, by: usize) -> (u32, u32) {
    #[cfg(target_arch = "wasm32")]
    {
        return unsafe { block8x8_sums_simd(luma, w, bx, by) };
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut s = 0u32;
        let mut s2 = 0u32;
        for y in 0..8 {
            let row = (by + y) * w + bx;
            for x in 0..8 {
                let v = luma[row + x] as u32;
                s += v;
                s2 += v * v;
            }
        }
        (s, s2)
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn block8x8_sums_simd(luma: &[u8], w: usize, bx: usize, by: usize) -> (u32, u32) {
    use core::arch::wasm32::*;
    assert!(luma.len() >= (by + 7) * w + bx + 8);
    let mut acc_s = u32x4_splat(0);
    let mut acc_s2 = i32x4_splat(0);
    let ones = i16x8_splat(1);
    for y in 0..8 {
        let row_ptr = luma.as_ptr().add((by + y) * w + bx);
        let bytes = v128_load64_zero(row_ptr as *const u64);
        let vals = u16x8_extend_low_u8x16(bytes);
        acc_s = i32x4_add(acc_s, i32x4_dot_i16x8(vals, ones));
        acc_s2 = i32x4_add(acc_s2, i32x4_dot_i16x8(vals, vals));
    }
    let s = u32x4_extract_lane::<0>(acc_s)
        + u32x4_extract_lane::<1>(acc_s)
        + u32x4_extract_lane::<2>(acc_s)
        + u32x4_extract_lane::<3>(acc_s);
    let s2 = i32x4_extract_lane::<0>(acc_s2) as u32
        + i32x4_extract_lane::<1>(acc_s2) as u32
        + i32x4_extract_lane::<2>(acc_s2) as u32
        + i32x4_extract_lane::<3>(acc_s2) as u32;
    (s, s2)
}

fn edge_and_lum_sums(luma: &[u8], w: usize, h: usize) -> (u64, u64) {
    if w <= 1 || h <= 1 {
        return (0, 0);
    }
    #[cfg(target_arch = "wasm32")]
    {
        return unsafe { edge_and_lum_sums_simd(luma, w, h) };
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut sharp = 0u64;
        let mut lum_sum = 0u64;
        for y in 0..(h - 1) {
            let row = y * w;
            for x in 0..(w - 1) {
                let v = luma[row + x] as i32;
                lum_sum += v as u64;
                let rx = luma[row + x + 1] as i32;
                let dy = luma[row + w + x] as i32;
                if (rx - v).abs() > 24 || (dy - v).abs() > 24 {
                    sharp += 1;
                }
            }
        }
        (sharp, lum_sum)
    }
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn edge_and_lum_sums_simd(luma: &[u8], w: usize, h: usize) -> (u64, u64) {
    use core::arch::wasm32::*;
    assert!(luma.len() >= w * h);
    let mut sharp = 0u64;
    let mut lum_sum = 0u64;
    let thresh = u8x16_splat(24);
    let ones16 = i16x8_splat(1);
    let lim_x = w - 1;

    for y in 0..(h - 1) {
        let row = y * w;
        let next_row = row + w;
        let mut x = 0usize;
        let mut row_lum = u32x4_splat(0);
        while x + 16 <= lim_x {
            let cur = v128_load(luma.as_ptr().add(row + x) as *const v128);
            let right = v128_load(luma.as_ptr().add(row + x + 1) as *const v128);
            let down = v128_load(luma.as_ptr().add(next_row + x) as *const v128);

            let lo = u16x8_extend_low_u8x16(cur);
            let hi = u16x8_extend_high_u8x16(cur);
            row_lum = i32x4_add(row_lum, i32x4_dot_i16x8(lo, ones16));
            row_lum = i32x4_add(row_lum, i32x4_dot_i16x8(hi, ones16));

            let dx = u8x16_max(u8x16_sub_sat(cur, right), u8x16_sub_sat(right, cur));
            let dy = u8x16_max(u8x16_sub_sat(cur, down), u8x16_sub_sat(down, cur));
            let mx = u8x16_max(dx, dy);
            let mask = u8x16_gt(mx, thresh);
            let bitmask = u8x16_bitmask(mask) as u32;
            sharp += bitmask.count_ones() as u64;
            x += 16;
        }
        lum_sum += (u32x4_extract_lane::<0>(row_lum) as u64)
            + (u32x4_extract_lane::<1>(row_lum) as u64)
            + (u32x4_extract_lane::<2>(row_lum) as u64)
            + (u32x4_extract_lane::<3>(row_lum) as u64);
        while x < lim_x {
            let v = luma[row + x] as i32;
            lum_sum += v as u64;
            let rx = luma[row + x + 1] as i32;
            let dy = luma[next_row + x] as i32;
            if (rx - v).abs() > 24 || (dy - v).abs() > 24 {
                sharp += 1;
            }
            x += 1;
        }
    }
    (sharp, lum_sum)
}

/// Exact `verify-core.js` `pngStats` math on decoded image.
pub fn compute_png_stats(img: ImgRef<'_>, counts: &mut Vec<u32>) -> PngStats {
    let w = img.w;
    let h = img.h;
    let n = w * h;
    counts.resize(COLOR_HIST_SIZE, 0);
    counts.fill(0);
    let mut cells = [0u32; 64];
    let mut cell_n = [0u32; 64];

    for y in 0..h {
        let cy = ((y * 8) / h).min(7) * 8;
        let row = y * img.stride;
        for x in 0..w {
            let i = row + x * img.bpp;
            let r = img.px[i];
            let g = img.px[i + 1];
            let b = img.px[i + 2];
            let key = (((r as usize) >> 3) << 10) | (((g as usize) >> 3) << 5) | ((b as usize) >> 3);
            counts[key] += 1;
            let cell = cy + ((x * 8) / w).min(7);
            cells[cell] += r as u32 + g as u32 + b as u32;
            cell_n[cell] += 1;
        }
    }

    let mut top = 0u32;
    let mut colors = 0usize;
    for &c in counts.iter() {
        if c > 0 {
            colors += 1;
            if c > top {
                top = c;
            }
        }
    }

    let mut hash = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for i in 0..64 {
        let denom = cell_n[i].max(1) as f64;
        let v = (((cells[i] as f64) / denom) / 48.0).trunc() as usize;
        hash.push(HEX[v.min(15)] as char);
    }

    PngStats {
        w,
        h,
        ok: true,
        top: (top as f64) / (n.max(1) as f64),
        other: n.saturating_sub(top as usize),
        colors,
        hash,
    }
}

/// Exact `originality.js` `lookOf(img)` math.
pub fn compute_look_of(img: ImgRef<'_>) -> Option<LookOf> {
    if img.w == 0 || img.h == 0 {
        return None;
    }
    let w = img.w;
    let h = img.h;
    const GW: usize = 9;
    const GH: usize = 8;
    let mut cells = [0.0f64; GW * GH];
    let mut cn = [0u32; GW * GH];
    let mut pal_counts = [0u32; 512];
    let mut pal_order = [0u16; 512];
    let mut next_order = 1u16;

    let step = (((w as f64) * (h as f64)) / 40_000.0)
        .sqrt()
        .floor()
        .max(1.0) as usize;

    let mut y = 0usize;
    while y < h {
        let cy = ((y * GH) / h).min(GH - 1) * GW;
        let row = y * img.stride;
        let mut x = 0usize;
        while x < w {
            let i = row + x * img.bpp;
            let r = img.px[i];
            let g = img.px[i + 1];
            let b = img.px[i + 2];
            let c = cy + ((x * GW) / w).min(GW - 1);
            cells[c] += 0.299 * (r as f64) + 0.587 * (g as f64) + 0.114 * (b as f64);
            cn[c] += 1;
            let k = (((r as usize) >> 5) << 6) | (((g as usize) >> 5) << 3) | ((b as usize) >> 5);
            if pal_counts[k] == 0 {
                pal_order[k] = next_order;
                next_order += 1;
            }
            pal_counts[k] += 1;
            x += step;
        }
        y += step;
    }

    let mut hex = String::with_capacity(16);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut nibble = 0u8;
    let mut bit_idx = 0u8;
    for gy in 0..GH {
        for gx in 0..(GW - 1) {
            let idx = gy * GW + gx;
            let a = cells[idx] / (cn[idx].max(1) as f64);
            let b = cells[idx + 1] / (cn[idx + 1].max(1) as f64);
            nibble = (nibble << 1) | u8::from(a > b);
            bit_idx += 1;
            if bit_idx == 4 {
                hex.push(HEX[nibble as usize] as char);
                nibble = 0;
                bit_idx = 0;
            }
        }
    }

    let mut entries: Vec<(u16, u32, u16)> = Vec::new();
    for k in 0..512usize {
        if pal_counts[k] > 0 {
            entries.push((k as u16, pal_counts[k], pal_order[k]));
        }
    }
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.2.cmp(&b.2)));
    let palette = entries.into_iter().take(8).map(|(k, _, _)| k).collect();

    Some(LookOf {
        dhash: hex,
        palette,
    })
}

/// Exact `craft-review.js` `motionBetween(a, b)` math.
pub fn compute_motion_between(
    a: ImgRef<'_>,
    b: ImgRef<'_>,
    luma_a: &mut Vec<u8>,
    luma_b: &mut Vec<u8>,
) -> f64 {
    if a.w == 0 || a.h == 0 || a.w != b.w || a.h != b.h {
        return 0.0;
    }
    fill_luma(a, luma_a);
    fill_luma(b, luma_b);
    let w = a.w;
    let h = a.h;
    let mut moved = 0u32;
    let mut blocks = 0u32;
    let mut by = 0usize;
    while by + 16 <= h {
        let mut bx = 0usize;
        while bx + 16 <= w {
            let mut d = 0u32;
            let mut y = 0usize;
            while y < 16 {
                let row = (by + y) * w + bx;
                let mut x = 0usize;
                while x < 16 {
                    let va = luma_a[row + x] as i32;
                    let vb = luma_b[row + x] as i32;
                    d += (va - vb).unsigned_abs();
                    x += 2;
                }
                y += 2;
            }
            blocks += 1;
            if (d as f64) / 64.0 > 2.5 {
                moved += 1;
            }
            bx += 16;
        }
        by += 16;
    }
    if blocks > 0 {
        (moved as f64) / (blocks as f64)
    } else {
        0.0
    }
}

/// Exact `verify-core.js` `pixelChange(a, b)` math.
pub fn compute_pixel_change(a: ImgRef<'_>, b: ImgRef<'_>) -> f64 {
    if a.w == 0 || a.h == 0 || a.w != b.w || a.h != b.h {
        return 0.0;
    }
    let mut n = 0usize;
    let mut all = 0usize;
    let mut y = 0usize;
    while y < a.h {
        let row_a = y * a.stride;
        let row_b = y * b.stride;
        let mut x = 0usize;
        while x < a.w {
            let i = row_a + x * a.bpp;
            let j = row_b + x * b.bpp;
            all += 1;
            let diff = (a.px[i] as i32 - b.px[j] as i32).abs()
                + (a.px[i + 1] as i32 - b.px[j + 1] as i32).abs()
                + (a.px[i + 2] as i32 - b.px[j + 2] as i32).abs();
            if diff > 36 {
                n += 1;
            }
            x += 2;
        }
        y += 2;
    }
    if all > 0 {
        (n as f64) / (all as f64)
    } else {
        0.0
    }
}

fn fill_cell_means(img: ImgRef<'_>, cell: usize, cw: usize, ch: usize, sum: &mut Vec<f64>, n: &mut Vec<u32>) {
    let total = cw * ch;
    sum.resize(total * 3, 0.0);
    sum.fill(0.0);
    n.resize(total, 0);
    n.fill(0);

    let mut y = 0usize;
    while y < img.h {
        let cy = (y / cell) * cw;
        let row = y * img.stride;
        let mut x = 0usize;
        while x < img.w {
            let i = row + x * img.bpp;
            let c = cy + (x / cell);
            sum[c * 3] += img.px[i] as f64;
            sum[c * 3 + 1] += img.px[i + 1] as f64;
            sum[c * 3 + 2] += img.px[i + 2] as f64;
            n[c] += 1;
            x += 2;
        }
        y += 2;
    }
    for c in 0..total {
        let denom = n[c].max(1) as f64;
        sum[c * 3] /= denom;
        sum[c * 3 + 1] /= denom;
        sum[c * 3 + 2] /= denom;
    }
}

/// Exact `verify-core.js` `noveltyCells` math on decoded frames.
pub fn compute_novelty_cells(
    rounds: &[(ImgRef<'_>, ImgRef<'_>, ImgRef<'_>)],
    cell: usize,
    moved: f64,
    means_pool: &mut Vec<Vec<f64>>,
    cell_n: &mut Vec<u32>,
) -> NoveltyResult {
    if rounds.is_empty() || cell == 0 {
        return NoveltyResult {
            idle: 0,
            idle2: 0,
            input: 0,
            inputs: Vec::new(),
        };
    }
    let w0 = rounds[0].0.w;
    let h0 = rounds[0].0.h;
    if w0 == 0 || h0 == 0 {
        return NoveltyResult {
            idle: 0,
            idle2: 0,
            input: 0,
            inputs: Vec::new(),
        };
    }

    let ok_indices: Vec<usize> = rounds
        .iter()
        .enumerate()
        .filter_map(|(idx, (a, b, e))| {
            if a.w == w0 && a.h == h0 && b.w == w0 && b.h == h0 && e.w == w0 && e.h == h0 {
                Some(idx)
            } else {
                None
            }
        })
        .collect();
    if ok_indices.len() < 2 {
        return NoveltyResult {
            idle: 0,
            idle2: 0,
            input: 0,
            inputs: Vec::new(),
        };
    }

    let cw = w0.div_ceil(cell);
    let ch = h0.div_ceil(cell);
    let total = cw * ch;

    let needed = ok_indices.len() * 3;
    if means_pool.len() < needed {
        means_pool.resize_with(needed, Vec::new);
    }

    for (k, &ri) in ok_indices.iter().enumerate() {
        let (a, b, e) = rounds[ri];
        fill_cell_means(a, cell, cw, ch, &mut means_pool[k * 3], cell_n);
        fill_cell_means(b, cell, cw, ch, &mut means_pool[k * 3 + 1], cell_n);
        fill_cell_means(e, cell, cw, ch, &mut means_pool[k * 3 + 2], cell_n);
    }

    let rcount = ok_indices.len();
    let mut idle_masks = vec![false; rcount * total];
    let mut input_masks = vec![false; rcount * total];
    let mut idle_count_per_cell = vec![0u32; total];

    for r in 0..rcount {
        let ma = &means_pool[r * 3];
        let mb = &means_pool[r * 3 + 1];
        let me = &means_pool[r * 3 + 2];
        let off = r * total;
        for c in 0..total {
            let da = ((ma[c * 3] - mb[c * 3]).abs()
                + (ma[c * 3 + 1] - mb[c * 3 + 1]).abs()
                + (ma[c * 3 + 2] - mb[c * 3 + 2]).abs())
                / 3.0;
            if da > moved {
                idle_masks[off + c] = true;
                idle_count_per_cell[c] += 1;
            }
            let de = ((mb[c * 3] - me[c * 3]).abs()
                + (mb[c * 3 + 1] - me[c * 3 + 1]).abs()
                + (mb[c * 3 + 2] - me[c * 3 + 2]).abs())
                / 3.0;
            if de > moved {
                input_masks[off + c] = true;
            }
        }
    }

    let mut idle_each: Vec<usize> = (0..rcount)
        .map(|r| {
            let off = r * total;
            (0..total)
                .filter(|&c| idle_masks[off + c] && idle_count_per_cell[c] == 1)
                .count()
        })
        .collect();
    idle_each.sort_by(|a, b| b.cmp(a));

    let inputs: Vec<usize> = (0..rcount)
        .map(|r| {
            let off = r * total;
            (0..total)
                .filter(|&c| input_masks[off + c] && idle_count_per_cell[c] == 0)
                .count()
        })
        .collect();

    let min_input = inputs.iter().copied().min().unwrap_or(0);
    NoveltyResult {
        idle: idle_each.first().copied().unwrap_or(0),
        idle2: idle_each.get(1).copied().unwrap_or(0),
        input: min_input,
        inputs,
    }
}

/// Exact `verify-core.js` `followCells` math on decoded frames.
pub fn compute_follow_cells(
    as_imgs: &[ImgRef<'_>],
    bs_imgs: &[ImgRef<'_>],
    cell: usize,
    same: f64,
    differ: f64,
    means_pool: &mut Vec<Vec<f64>>,
    cell_n: &mut Vec<u32>,
) -> usize {
    if as_imgs.len() < 2 || bs_imgs.len() < 2 || cell == 0 {
        return 0;
    }
    let w0 = as_imgs[0].w;
    let h0 = as_imgs[0].h;
    if w0 == 0 || h0 == 0 {
        return 0;
    }
    if as_imgs
        .iter()
        .chain(bs_imgs.iter())
        .any(|p| p.w != w0 || p.h != h0)
    {
        return 0;
    }

    let cw = w0.div_ceil(cell);
    let ch = h0.div_ceil(cell);
    let total = cw * ch;
    let total_pics = as_imgs.len() + bs_imgs.len();
    if means_pool.len() < total_pics {
        means_pool.resize_with(total_pics, Vec::new);
    }
    for (idx, img) in as_imgs.iter().chain(bs_imgs.iter()).enumerate() {
        fill_cell_means(*img, cell, cw, ch, &mut means_pool[idx], cell_n);
    }

    let dist = |p: &[f64], q: &[f64], c: usize| -> f64 {
        ((p[c * 3] - q[c * 3]).abs()
            + (p[c * 3 + 1] - q[c * 3 + 1]).abs()
            + (p[c * 3 + 2] - q[c * 3 + 2]).abs())
            / 3.0
    };

    let a_len = as_imgs.len();
    let mut count = 0usize;
    for c in 0..total {
        let mut ok = true;
        for i in 1..a_len {
            if dist(&means_pool[0], &means_pool[i], c) > same {
                ok = false;
                break;
            }
        }
        if ok {
            for i in 1..bs_imgs.len() {
                if dist(&means_pool[a_len], &means_pool[a_len + i], c) > same {
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            'outer: for i in 0..a_len {
                for j in 0..bs_imgs.len() {
                    if dist(&means_pool[i], &means_pool[a_len + j], c) < differ {
                        ok = false;
                        break 'outer;
                    }
                }
            }
        }
        if ok {
            count += 1;
        }
    }
    count
}

/// Exact `cover-spec.js` `imageSize(buf)` math for PNG, JPEG, and WebP.
pub fn image_size(u: &[u8]) -> Option<ImageSize> {
    if u.len() > 24 && u[0] == 0x89 && u[1] == 0x50 && u[2] == 0x4e && u[3] == 0x47 {
        let width = u32::from_be_bytes([u[16], u[17], u[18], u[19]]);
        let height = u32::from_be_bytes([u[20], u[21], u[22], u[23]]);
        return Some(ImageSize {
            width,
            height,
            kind: "png",
        });
    }
    if u.len() > 4 && u[0] == 0xff && u[1] == 0xd8 {
        let mut p = 2usize;
        while p + 9 < u.len() {
            if u[p] != 0xff {
                p += 1;
                continue;
            }
            let m = u[p + 1];
            if m == 0xff {
                p += 1;
                continue;
            }
            if m == 0xd8 || m == 0x01 || (0xd0..=0xd7).contains(&m) {
                p += 2;
                continue;
            }
            let seg_len = u16::from_be_bytes([u[p + 2], u[p + 3]]) as usize;
            if (0xc0..=0xcf).contains(&m) && m != 0xc4 && m != 0xc8 && m != 0xcc {
                let height = u16::from_be_bytes([u[p + 5], u[p + 6]]) as u32;
                let width = u16::from_be_bytes([u[p + 7], u[p + 8]]) as u32;
                return Some(ImageSize {
                    width,
                    height,
                    kind: "jpeg",
                });
            }
            p += 2 + seg_len;
        }
        return None;
    }
    if u.len() > 30 && &u[0..4] == b"RIFF" && &u[8..12] == b"WEBP" {
        let kind = &u[12..16];
        if kind == b"VP8X" {
            let width =
                (u[24] as u32 | ((u[25] as u32) << 8) | ((u[26] as u32) << 16)) + 1;
            let height =
                (u[27] as u32 | ((u[28] as u32) << 8) | ((u[29] as u32) << 16)) + 1;
            return Some(ImageSize {
                width,
                height,
                kind: "webp",
            });
        }
        if kind == b"VP8 " {
            let width = u16::from_le_bytes([u[26], u[27]]) as u32 & 0x3fff;
            let height = u16::from_le_bytes([u[28], u[29]]) as u32 & 0x3fff;
            return Some(ImageSize {
                width,
                height,
                kind: "webp",
            });
        }
        if kind == b"VP8L" {
            let b = &u[21..25];
            let width = 1 + ((((b[1] as u32) & 0x3f) << 8) | (b[0] as u32));
            let height = 1
                + ((((b[3] as u32) & 0x0f) << 10)
                    | ((b[2] as u32) << 2)
                    | (((b[1] as u32) & 0xc0) >> 6));
            return Some(ImageSize {
                width,
                height,
                kind: "webp",
            });
        }
    }
    None
}

pub fn handle_png_analyze(input: &[u8], scratch: &mut Scratch) -> Result<Vec<u8>, String> {
    let (hdr_bytes, png_bytes) = parse_framed(input)?;
    let hdr: AnalyzeHeader = if hdr_bytes.is_empty() {
        AnalyzeHeader {
            mode: "all".to_string(),
            strict_8bit_rgb_rgba: false,
        }
    } else {
        serde_json::from_slice(hdr_bytes).map_err(|e| format!("invalid analyze header: {e}"))?
    };

    let want_metrics = hdr.mode == "metrics" || hdr.mode == "all";
    let want_stats = hdr.mode == "stats" || hdr.mode == "all";
    let want_look = hdr.mode == "look" || hdr.mode == "all";
    if !want_metrics && !want_stats && !want_look {
        return Err(format!("unknown analyze mode: {}", hdr.mode));
    }

    let outcome = decode_png_into(
        png_bytes,
        hdr.strict_8bit_rgb_rgba,
        &mut scratch.raw_frame,
        &mut scratch.px_a,
    )?;

    let resp = match outcome {
        DecodeOutcome::StrictRejected => AnalyzeResponse {
            ok: false,
            metrics: None,
            stats: if want_stats {
                Some(PngStats {
                    w: 0,
                    h: 0,
                    ok: false,
                    top: 1.0,
                    other: 0,
                    colors: 0,
                    hash: String::new(),
                })
            } else {
                None
            },
            look: None,
        },
        DecodeOutcome::Decoded { w, h, bpp } => {
            let img = ImgRef {
                w,
                h,
                bpp,
                stride: w * bpp,
                px: &scratch.px_a[..w * h * bpp],
            };
            AnalyzeResponse {
                ok: true,
                metrics: if want_metrics {
                    Some(compute_image_metrics(img, &mut scratch.luma_a))
                } else {
                    None
                },
                stats: if want_stats {
                    Some(compute_png_stats(img, &mut scratch.color_counts))
                } else {
                    None
                },
                look: if want_look {
                    compute_look_of(img)
                } else {
                    None
                },
            }
        }
    };

    serde_json::to_vec(&resp).map_err(|e| format!("json encode error: {e}"))
}

pub fn handle_png_motion(input: &[u8], scratch: &mut Scratch) -> Result<Vec<u8>, String> {
    if input.len() < 4 {
        return Err("motion input too short (< 4 bytes)".to_string());
    }
    let len_a = u32::from_le_bytes([input[0], input[1], input[2], input[3]]) as usize;
    let split = 4usize
        .checked_add(len_a)
        .ok_or_else(|| "lenA overflow".to_string())?;
    if split > input.len() {
        return Err("lenA exceeds input length".to_string());
    }
    let png_a = &input[4..split];
    let png_b = &input[split..];

    let out_a = decode_png_into(png_a, false, &mut scratch.raw_frame, &mut scratch.px_a)?;
    let out_b = decode_png_into(png_b, false, &mut scratch.raw_frame, &mut scratch.px_b)?;

    let resp = match (out_a, out_b) {
        (
            DecodeOutcome::Decoded {
                w: wa,
                h: ha,
                bpp: bppa,
            },
            DecodeOutcome::Decoded {
                w: wb,
                h: hb,
                bpp: bppb,
            },
        ) => {
            let img_a = ImgRef {
                w: wa,
                h: ha,
                bpp: bppa,
                stride: wa * bppa,
                px: &scratch.px_a[..wa * ha * bppa],
            };
            let img_b = ImgRef {
                w: wb,
                h: hb,
                bpp: bppb,
                stride: wb * bppb,
                px: &scratch.px_b[..wb * hb * bppb],
            };
            MotionResponse {
                motion_between: compute_motion_between(
                    img_a,
                    img_b,
                    &mut scratch.luma_a,
                    &mut scratch.luma_b,
                ),
                pixel_change: compute_pixel_change(img_a, img_b),
            }
        }
        _ => MotionResponse {
            motion_between: 0.0,
            pixel_change: 0.0,
        },
    };

    serde_json::to_vec(&resp).map_err(|e| format!("json encode error: {e}"))
}

struct OwnedImg {
    w: usize,
    h: usize,
    bpp: usize,
    px: Vec<u8>,
}

impl OwnedImg {
    fn as_ref(&self) -> ImgRef<'_> {
        ImgRef {
            w: self.w,
            h: self.h,
            bpp: self.bpp,
            stride: self.w * self.bpp,
            px: &self.px,
        }
    }
}

pub fn handle_png_probes(input: &[u8], scratch: &mut Scratch) -> Result<Vec<u8>, String> {
    let (hdr_bytes, payload) = parse_framed(input)?;
    let hdr: ProbesHeader =
        serde_json::from_slice(hdr_bytes).map_err(|e| format!("invalid probes header: {e}"))?;

    let mut decoded: Vec<Option<OwnedImg>> = Vec::with_capacity(hdr.lengths.len());
    let mut offset = 0usize;
    for &len in &hdr.lengths {
        let len = len as usize;
        let end = offset
            .checked_add(len)
            .ok_or_else(|| "probe length overflow".to_string())?;
        if end > payload.len() {
            return Err("probe PNG slice out of bounds".to_string());
        }
        if len == 0 {
            decoded.push(None);
        } else {
            let mut px = Vec::new();
            match decode_png_into(&payload[offset..end], false, &mut scratch.raw_frame, &mut px)? {
                DecodeOutcome::Decoded { w, h, bpp } => {
                    decoded.push(Some(OwnedImg { w, h, bpp, px }));
                }
                DecodeOutcome::StrictRejected => decoded.push(None),
            }
        }
        offset = end;
    }

    match hdr.mode.as_str() {
        "novelty" => {
            if decoded.len() % 3 != 0 {
                return Err("novelty lengths must be a multiple of 3 (a, b, e)".to_string());
            }
            let mut rounds: Vec<(ImgRef<'_>, ImgRef<'_>, ImgRef<'_>)> = Vec::new();
            for chunk in decoded.chunks_exact(3) {
                if let (Some(a), Some(b), Some(e)) = (&chunk[0], &chunk[1], &chunk[2]) {
                    rounds.push((a.as_ref(), b.as_ref(), e.as_ref()));
                }
            }
            let res = compute_novelty_cells(
                &rounds,
                hdr.cell,
                hdr.moved,
                &mut scratch.means_pool,
                &mut scratch.cell_n,
            );
            serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
        }
        "follow" => {
            if hdr.as_count > decoded.len() {
                return Err("asCount exceeds decoded image count".to_string());
            }
            let (as_slice, bs_slice) = decoded.split_at(hdr.as_count);
            if as_slice.iter().any(|x| x.is_none()) || bs_slice.iter().any(|x| x.is_none()) {
                return serde_json::to_vec(&0usize).map_err(|e| format!("json encode error: {e}"));
            }
            let as_refs: Vec<ImgRef<'_>> =
                as_slice.iter().filter_map(|x| x.as_ref().map(|o| o.as_ref())).collect();
            let bs_refs: Vec<ImgRef<'_>> =
                bs_slice.iter().filter_map(|x| x.as_ref().map(|o| o.as_ref())).collect();
            let count = compute_follow_cells(
                &as_refs,
                &bs_refs,
                hdr.cell,
                hdr.same,
                hdr.differ,
                &mut scratch.means_pool,
                &mut scratch.cell_n,
            );
            serde_json::to_vec(&count).map_err(|e| format!("json encode error: {e}"))
        }
        other => Err(format!("unknown probes mode: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = 0xffff_ffffu32;
        for &b in bytes {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xedb8_8320 & mask);
            }
        }
        !crc
    }

    fn png_chunk(chunk_type: &[u8; 4], data: &[u8], out: &mut Vec<u8>) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        let mut crc_buf = Vec::with_capacity(4 + data.len());
        crc_buf.extend_from_slice(chunk_type);
        crc_buf.extend_from_slice(data);
        out.extend_from_slice(&crc32(&crc_buf).to_be_bytes());
    }

    fn adler32(bytes: &[u8]) -> u32 {
        let mut s1 = 1u32;
        let mut s2 = 0u32;
        for &b in bytes {
            s1 = (s1 + b as u32) % 65521;
            s2 = (s2 + s1) % 65521;
        }
        (s2 << 16) | s1
    }

    fn encode_adam7_2x2_rgba(pixels: [[u8; 4]; 4]) -> Vec<u8> {
        // 2x2 Adam7 passes with pixels:
        // Pass 1 (x=0,y=0): pixels[0]
        // Pass 5 (x=1,y=0): pixels[1]
        // Pass 6 (y=1, x=0..2): pixels[2], pixels[3]
        let mut raw = Vec::new();
        raw.push(0); // filter None
        raw.extend_from_slice(&pixels[0]);
        raw.push(0);
        raw.extend_from_slice(&pixels[1]);
        raw.push(0);
        raw.extend_from_slice(&pixels[2]);
        raw.extend_from_slice(&pixels[3]);

        // Uncompressed zlib stream (stored block)
        let mut zlib = Vec::new();
        zlib.extend_from_slice(&[0x78, 0x01, 0x01]);
        let len = raw.len() as u16;
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&(!len).to_le_bytes());
        zlib.extend_from_slice(&raw);
        zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

        let mut out = Vec::new();
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&2u32.to_be_bytes());
        ihdr.extend_from_slice(&2u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 1]); // 8-bit RGBA, interlace = 1 (Adam7)
        png_chunk(b"IHDR", &ihdr, &mut out);
        png_chunk(b"IDAT", &zlib, &mut out);
        png_chunk(b"IEND", &[], &mut out);
        out
    }

    fn encode_test_png(
        w: u32,
        h: u32,
        color_type: png::ColorType,
        bit_depth: png::BitDepth,
        data: &[u8],
        palette: Option<&[u8]>,
        trns: Option<&[u8]>,
    ) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, w, h);
            encoder.set_color(color_type);
            encoder.set_depth(bit_depth);
            if let Some(p) = palette {
                encoder.set_palette(p);
            }
            if let Some(t) = trns {
                encoder.set_trns(t);
            }
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(data).unwrap();
        }
        out
    }

    fn make_frame(in_header: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut buf = Vec::with_capacity(4 + in_header.len() + payload.len());
        buf.extend_from_slice(&(in_header.len() as u32).to_le_bytes());
        buf.extend_from_slice(in_header);
        buf.extend_from_slice(payload);
        buf
    }

    #[test]
    fn decodes_all_png_variants_and_strict_flag() {
        let mut scratch = Scratch::new();

        // 1. 8-bit RGB
        let rgb_px = vec![200u8, 100, 50, 10, 20, 30, 40, 50, 60, 255, 0, 128];
        let rgb_png = encode_test_png(2, 2, png::ColorType::Rgb, png::BitDepth::Eight, &rgb_px, None, None);
        let res = handle_png_analyze(&make_frame(br#"{"mode":"stats","strict_8bit_rgb_rgba":true}"#, &rgb_png), &mut scratch).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&res).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["stats"]["w"], 2);
        assert_eq!(v["stats"]["h"], 2);

        // 2. Indexed PLTE + tRNS (rejected when strict=true, decoded when strict=false)
        let idx_data = vec![0u8, 1, 1, 0];
        let plte = vec![255u8, 0, 0, 0, 255, 0];
        let trns = vec![255u8, 128];
        let idx_png = encode_test_png(2, 2, png::ColorType::Indexed, png::BitDepth::Eight, &idx_data, Some(&plte), Some(&trns));
        let strict_res = handle_png_analyze(&make_frame(br#"{"mode":"stats","strict_8bit_rgb_rgba":true}"#, &idx_png), &mut scratch).unwrap();
        let sv: serde_json::Value = serde_json::from_slice(&strict_res).unwrap();
        assert_eq!(sv["ok"], false);
        assert_eq!(sv["stats"]["ok"], false);

        let full_res = handle_png_analyze(&make_frame(br#"{"mode":"stats","strict_8bit_rgb_rgba":false}"#, &idx_png), &mut scratch).unwrap();
        let fv: serde_json::Value = serde_json::from_slice(&full_res).unwrap();
        assert_eq!(fv["ok"], true);
        assert_eq!(fv["stats"]["colors"], 2);

        // 3. 16-bit Grayscale
        let g16_data = vec![0xffu8, 0x00, 0x00, 0x00, 0x80, 0x00, 0x40, 0x00];
        let g16_png = encode_test_png(2, 2, png::ColorType::Grayscale, png::BitDepth::Sixteen, &g16_data, None, None);
        let g16_res = handle_png_analyze(&make_frame(br#"{"mode":"all"}"#, &g16_png), &mut scratch).unwrap();
        let gv: serde_json::Value = serde_json::from_slice(&g16_res).unwrap();
        assert_eq!(gv["ok"], true);
        assert_eq!(gv["stats"]["w"], 2);
        assert_eq!(gv["stats"]["colors"], 4);

        // 4. 4-bit Grayscale
        let g4_data = vec![0x0f, 0x5a]; // 2x2: [0, 15], [5, 10]
        let g4_png = encode_test_png(2, 2, png::ColorType::Grayscale, png::BitDepth::Four, &g4_data, None, None);
        let g4_res = handle_png_analyze(&make_frame(br#"{"mode":"stats"}"#, &g4_png), &mut scratch).unwrap();
        let g4v: serde_json::Value = serde_json::from_slice(&g4_res).unwrap();
        assert_eq!(g4v["ok"], true);
        assert_eq!(g4v["stats"]["colors"], 4);

        // 5. Adam7 interlaced RGBA
        let adam7_png = encode_adam7_2x2_rgba([
            [255, 0, 0, 255],
            [0, 255, 0, 255],
            [0, 0, 255, 255],
            [255, 255, 0, 255],
        ]);
        let a7_res = handle_png_analyze(&make_frame(br#"{"mode":"all"}"#, &adam7_png), &mut scratch).unwrap();
        let a7v: serde_json::Value = serde_json::from_slice(&a7_res).unwrap();
        assert_eq!(a7v["ok"], true);
        assert_eq!(a7v["stats"]["w"], 2);
        assert_eq!(a7v["stats"]["h"], 2);
        assert_eq!(a7v["stats"]["colors"], 4);
    }

    #[test]
    fn metrics_and_stats_and_look_match_js_formulas() {
        let w = 16usize;
        let h = 16usize;
        let mut px = vec![0u8; w * h * 3];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 3;
                px[i] = ((x * 17) % 256) as u8;
                px[i + 1] = ((y * 19) % 256) as u8;
                px[i + 2] = (((x + y) * 11) % 256) as u8;
            }
        }
        let img = ImgRef { w, h, bpp: 3, stride: w * 3, px: &px };
        let mut luma = Vec::new();
        let m = compute_image_metrics(img, &mut luma);
        assert_eq!(m.w, 16);
        assert_eq!(m.h, 16);
        assert!(m.detail > 0.9);
        assert_eq!(m.flat, 0.0);
        assert!(m.range > 100);
        assert!(m.hues >= 2);
        assert!(m.sat > 0.2);

        let mut counts = Vec::new();
        let s = compute_png_stats(img, &mut counts);
        assert_eq!(s.hash.len(), 64);
        assert!(s.colors > 10);

        let l = compute_look_of(img).unwrap();
        assert_eq!(l.dhash.len(), 16);
        assert!(!l.palette.is_empty());
        assert!(l.palette.len() <= 8);
    }

    #[test]
    fn motion_novelty_follow_and_image_size_parity() {
        let mut scratch = Scratch::new();
        let make_solid_png = |val: u8, w: u32, h: u32| {
            let px = vec![val; (w * h * 3) as usize];
            encode_test_png(w, h, png::ColorType::Rgb, png::BitDepth::Eight, &px, None, None)
        };
        let p1 = make_solid_png(10, 32, 32);
        let p2 = make_solid_png(200, 32, 32);
        let mut motion_in = Vec::new();
        motion_in.extend_from_slice(&(p1.len() as u32).to_le_bytes());
        motion_in.extend_from_slice(&p1);
        motion_in.extend_from_slice(&p2);
        let m_bytes = handle_png_motion(&motion_in, &mut scratch).unwrap();
        let mv: serde_json::Value = serde_json::from_slice(&m_bytes).unwrap();
        assert_eq!(mv["motionBetween"], 1.0);
        assert_eq!(mv["pixelChange"], 1.0);

        // image_size PNG, JPEG, WebP
        assert_eq!(
            image_size(&p1),
            Some(ImageSize { width: 32, height: 32, kind: "png" })
        );
        let jpeg = [
            0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xdb, 0, 3, 0, 0xff, 0xc2, 0, 11, 8,
            (720 >> 8) as u8, (720 & 255) as u8, (1280 >> 8) as u8, (1280 & 255) as u8,
            3, 0, 0, 0, 0, 0, 0,
        ];
        assert_eq!(
            image_size(&jpeg),
            Some(ImageSize { width: 1280, height: 720, kind: "jpeg" })
        );
        let mut webpx = vec![0u8; 40];
        webpx[0..4].copy_from_slice(b"RIFF");
        webpx[8..16].copy_from_slice(b"WEBPVP8X");
        let w1 = 1919u32;
        let h1 = 1079u32;
        webpx[24] = (w1 & 0xff) as u8;
        webpx[25] = ((w1 >> 8) & 0xff) as u8;
        webpx[26] = ((w1 >> 16) & 0xff) as u8;
        webpx[27] = (h1 & 0xff) as u8;
        webpx[28] = ((h1 >> 8) & 0xff) as u8;
        webpx[29] = ((h1 >> 16) & 0xff) as u8;
        assert_eq!(
            image_size(&webpx),
            Some(ImageSize { width: 1920, height: 1080, kind: "webp" })
        );

        // followCells & noveltyCells via handle_png_probes
        let mut p_follow = Vec::new();
        let mut lens = Vec::new();
        let a_png = make_solid_png(20, 48, 48);
        let b_png = make_solid_png(220, 48, 48);
        for img in [&a_png, &a_png, &b_png, &b_png] {
            lens.push(img.len() as u32);
            p_follow.extend_from_slice(img);
        }
        let hdr = serde_json::json!({
            "mode": "follow",
            "cell": 24,
            "same": 6.0,
            "differ": 18.0,
            "asCount": 2,
            "lengths": lens,
        });
        let f_out = handle_png_probes(&make_frame(hdr.to_string().as_bytes(), &p_follow), &mut scratch).unwrap();
        let f_count: usize = serde_json::from_slice(&f_out).unwrap();
        assert_eq!(f_count, 4);

        let mut p_nov = Vec::new();
        let mut nov_lens = Vec::new();
        for img in [&a_png, &a_png, &b_png, &a_png, &a_png, &b_png] {
            nov_lens.push(img.len() as u32);
            p_nov.extend_from_slice(img);
        }
        let nhdr = serde_json::json!({
            "mode": "novelty",
            "cell": 24,
            "moved": 8.0,
            "lengths": nov_lens,
        });
        let n_out = handle_png_probes(&make_frame(nhdr.to_string().as_bytes(), &p_nov), &mut scratch).unwrap();
        let n_res: NoveltyResult = serde_json::from_slice(&n_out).unwrap();
        assert_eq!(n_res, NoveltyResult { idle: 0, idle2: 0, input: 4, inputs: vec![4, 4] });
    }

    #[test]
    fn rgba_luma_pure_rgb_matches_exact_weights() {
        let mut scratch = Scratch::new();
        let cases: [([u8; 4], f64, u8); 3] = [
            ([255, 0, 0, 255], 76.0, 76),
            ([0, 255, 0, 255], 149.0, 149),
            ([0, 0, 255, 255], 28.0, 28),
        ];
        for (rgba, expected_lum, expected_u8) in cases {
            // 5x5 RGBA (25 pixels: exercises 4-pixel SIMD chunks + scalar tail)
            let mut px = Vec::with_capacity(25 * 4);
            for _ in 0..25 {
                px.extend_from_slice(&rgba);
            }
            let mut luma = Vec::new();
            let img = ImgRef { w: 5, h: 5, bpp: 4, stride: 20, px: &px };
            fill_luma(img, &mut luma);
            assert!(luma.iter().all(|&v| v == expected_u8));

            let png_bytes = encode_test_png(5, 5, png::ColorType::Rgba, png::BitDepth::Eight, &px, None, None);
            let res = handle_png_analyze(&make_frame(br#"{"mode":"metrics"}"#, &png_bytes), &mut scratch).unwrap();
            let v: serde_json::Value = serde_json::from_slice(&res).unwrap();
            assert_eq!(v["ok"], true);
            assert_eq!(v["metrics"]["lum"].as_f64(), Some(expected_lum));
        }
    }
}

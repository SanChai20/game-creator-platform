pub mod archive_pipe;
pub mod html_pipe;
pub mod oxc_pipe;
pub mod png_pipe;
pub mod sanctions_pipe;
pub mod sri_scan;

use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::cell::RefCell;
use std::slice;

const ALIGN: usize = 8;

thread_local! {
    static LAST_ERROR: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    pub(crate) static SCRATCH: RefCell<png_pipe::Scratch> = RefCell::new(png_pipe::Scratch::new());
}

pub(crate) fn set_last_error(msg: &str) {
    LAST_ERROR.with(|e| {
        let mut buf = e.borrow_mut();
        buf.clear();
        buf.extend_from_slice(msg.as_bytes());
    });
}

pub(crate) fn clear_last_error() {
    LAST_ERROR.with(|e| e.borrow_mut().clear());
}

/// Allocate `len` bytes aligned to 8 bytes. Returns 0 on OOM or invalid layout.
/// For `len == 0`, returns a non-zero sentinel address (`ALIGN`) that `dealloc(_, 0)` ignores.
#[no_mangle]
pub extern "C" fn alloc(len: u32) -> u32 {
    if len == 0 {
        return ALIGN as u32;
    }
    let Ok(layout) = Layout::from_size_align(len as usize, ALIGN) else {
        return 0;
    };
    let ptr = unsafe { std_alloc(layout) };
    if ptr.is_null() {
        0
    } else {
        ptr as u32
    }
}

/// Free a buffer previously allocated by `alloc` or returned by a Wasm entrypoint.
#[no_mangle]
pub extern "C" fn dealloc(ptr: u32, len: u32) {
    if ptr == 0 || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len as usize, ALIGN) {
        unsafe { std_dealloc(ptr as *mut u8, layout) };
    }
}

#[no_mangle]
pub extern "C" fn last_error_ptr() -> u32 {
    LAST_ERROR.with(|e| {
        let buf = e.borrow();
        if buf.is_empty() {
            0
        } else {
            buf.as_ptr() as u32
        }
    })
}

#[no_mangle]
pub extern "C" fn last_error_len() -> u32 {
    LAST_ERROR.with(|e| e.borrow().len() as u32)
}

fn read_input<'a>(in_ptr: u32, in_len: u32) -> Result<&'a [u8], &'static str> {
    if in_len == 0 {
        return Ok(&[]);
    }
    if in_ptr == 0 {
        return Err("null input pointer");
    }
    Ok(unsafe { slice::from_raw_parts(in_ptr as *const u8, in_len as usize) })
}

fn write_output(bytes: &[u8], out_len_ptr: u32) -> u32 {
    let out_len = bytes.len() as u32;
    if out_len_ptr != 0 {
        unsafe { *(out_len_ptr as *mut u32) = out_len };
    }
    let out_ptr = alloc(out_len);
    if out_ptr == 0 {
        set_last_error("out of memory allocating output buffer");
        if out_len_ptr != 0 {
            unsafe { *(out_len_ptr as *mut u32) = 0 };
        }
        return 0;
    }
    if out_len > 0 {
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr as *mut u8, bytes.len());
        }
    }
    out_ptr
}

fn run_entrypoint<F>(in_ptr: u32, in_len: u32, out_len_ptr: u32, f: F) -> u32
where
    F: FnOnce(&[u8], &mut png_pipe::Scratch) -> Result<Vec<u8>, String>,
{
    clear_last_error();
    let input = match read_input(in_ptr, in_len) {
        Ok(b) => b,
        Err(msg) => {
            set_last_error(msg);
            if out_len_ptr != 0 {
                unsafe { *(out_len_ptr as *mut u32) = 0 };
            }
            return 0;
        }
    };
    let result = SCRATCH.with(|s| {
        let mut scratch = s.borrow_mut();
        f(input, &mut scratch)
    });
    match result {
        Ok(out) => write_output(&out, out_len_ptr),
        Err(err) => {
            set_last_error(&err);
            if out_len_ptr != 0 {
                unsafe { *(out_len_ptr as *mut u32) = 0 };
            }
            0
        }
    }
}

/// Analyze a single PNG (`[u32_le json_header_len][json_header][raw png bytes]`).
#[no_mangle]
pub extern "C" fn m1a_png_analyze(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_entrypoint(in_ptr, in_len, out_len_ptr, png_pipe::handle_png_analyze)
}

/// Compare two PNGs (`[u32_le lenA][pngA][pngB]`) -> `{ motionBetween, pixelChange }`.
#[no_mangle]
pub extern "C" fn m1a_png_motion(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_entrypoint(in_ptr, in_len, out_len_ptr, png_pipe::handle_png_motion)
}

/// Run noveltyCells or followCells across packed PNGs (`[u32_le json_header_len][json_header][packed PNGs]`).
#[no_mangle]
pub extern "C" fn m1a_png_probes(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_entrypoint(in_ptr, in_len, out_len_ptr, png_pipe::handle_png_probes)
}

/// Parse PNG/JPEG/WebP dimensions from raw header bytes.
#[no_mangle]
pub extern "C" fn m1a_image_size(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_entrypoint(in_ptr, in_len, out_len_ptr, |input, _| {
        let res = png_pipe::image_size(input);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

fn run_m1b<F>(in_ptr: u32, in_len: u32, out_len_ptr: u32, f: F) -> u32
where
    F: FnOnce(&[u8]) -> Result<Vec<u8>, String>,
{
    run_entrypoint(in_ptr, in_len, out_len_ptr, |input, _| f(input))
}

/// Single-pass JS + HTML static check across a bundle (`POST /v1/m1b/check-bundle`).
#[no_mangle]
pub extern "C" fn m1b_check_bundle(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let req: oxc_pipe::CheckBundleRequest =
            serde_json::from_slice(input).map_err(|e| format!("invalid check-bundle json: {e}"))?;
        let res = oxc_pipe::check_bundle(&req);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

/// Batch JS minification + JS/CSS/HTML inline source-map removal (`POST /v1/m1b/minify-clean`).
#[no_mangle]
pub extern "C" fn m1b_minify_clean(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let req: oxc_pipe::MinifyCleanRequest =
            serde_json::from_slice(input).map_err(|e| format!("invalid minify-clean json: {e}"))?;
        let res = oxc_pipe::minify_clean(&req);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

/// SIMD SRI digest scan across framed file bytes (`POST /v1/m1b/sri-scan`).
#[no_mangle]
pub extern "C" fn m1b_sri_scan(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, sri_scan::handle_sri_scan)
}

/// Originality tokenizing, winnowing, distinctFile, and contentNames (`POST /v1/m1b/fingerprint-bundle`).
#[no_mangle]
pub extern "C" fn m1b_fingerprint_bundle(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let req: oxc_pipe::FingerprintBundleRequest =
            serde_json::from_slice(input).map_err(|e| format!("invalid fingerprint-bundle json: {e}"))?;
        let res = oxc_pipe::fingerprint_bundle(&req);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

/// Offset-preserving HTML5 scan (`scanHtml` parity). Input: raw UTF-8 HTML bytes.
#[no_mangle]
pub extern "C" fn m1b_scan_html(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let html = std::str::from_utf8(input).map_err(|e| format!("invalid utf8: {e}"))?;
        let els = html_pipe::scan_html(html);
        serde_json::to_vec(&els).map_err(|e| format!("json encode error: {e}"))
    })
}

/// Clean inline source maps from an HTML page (`cleanHtml` parity). Input: raw UTF-8 HTML bytes.
#[no_mangle]
pub extern "C" fn m1b_clean_html(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let html = std::str::from_utf8(input).map_err(|e| format!("invalid utf8: {e}"))?;
        let res = html_pipe::clean_html(html, &oxc_pipe::clean_js_inline_maps);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

#[derive(serde::Deserialize)]
struct CleanInlineMapsReq {
    text: String,
    #[serde(default = "default_js_kind")]
    kind: String,
}

fn default_js_kind() -> String {
    "js".to_string()
}

/// Clean inline source maps from JS/CSS/HTML (`cleanInlineMaps` parity).
#[no_mangle]
pub extern "C" fn m1b_clean_inline_maps(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let req: CleanInlineMapsReq =
            serde_json::from_slice(input).map_err(|e| format!("invalid clean-inline-maps json: {e}"))?;
        let res = oxc_pipe::clean_inline_maps(&req.text, &req.kind);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

#[derive(serde::Deserialize)]
struct DeviceIssuesFileInput {
    file: String,
    #[serde(default)]
    src: Option<String>,
    #[serde(default)]
    syntax: Option<Vec<oxc_pipe::DeviceFinding>>,
    #[serde(default)]
    apis: Option<Vec<oxc_pipe::DeviceFinding>>,
    #[serde(default, rename = "lineOffset")]
    line_offset: usize,
}

#[derive(serde::Deserialize)]
struct DeviceIssuesReq {
    files: Vec<DeviceIssuesFileInput>,
    #[serde(default)]
    paths: Vec<String>,
}

/// Device compatibility checks (Safari syntax, missing Web APIs, Ogg-only audio).
#[no_mangle]
pub extern "C" fn m1b_device_issues(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let req: DeviceIssuesReq =
            serde_json::from_slice(input).map_err(|e| format!("invalid device-issues json: {e}"))?;
        let mut computed: Vec<(String, Vec<oxc_pipe::DeviceFinding>, Vec<oxc_pipe::DeviceFinding>, usize)> =
            Vec::with_capacity(req.files.len());
        for f in req.files {
            let (syn, api) = if let (Some(s), Some(a)) = (f.syntax, f.apis) {
                (s, a)
            } else if let Some(src) = f.src.as_deref() {
                let mapper = html_pipe::OffsetMapper::new(src);
                let mut syn_out = Vec::new();
                for (st, allow_ret) in [
                    (oxc_span::SourceType::mjs(), false),
                    (oxc_span::SourceType::default().with_script(true), true),
                ] {
                    let alloc = oxc_allocator::Allocator::default();
                    let ret = oxc_parser::Parser::new(&alloc, src, st)
                        .with_options(oxc_parser::ParseOptions {
                            allow_return_outside_function: allow_ret,
                            preserve_parens: false,
                            ..oxc_parser::ParseOptions::default()
                        })
                        .parse();
                    if !ret.panicked && !ret.diagnostics.has_errors() {
                        syn_out = oxc_pipe::syntax_findings_from_program(&ret.program, &mapper);
                        break;
                    }
                }
                let api_out = oxc_pipe::api_findings(src, &mapper);
                (syn_out, api_out)
            } else {
                (Vec::new(), Vec::new())
            };
            computed.push((f.file, syn, api, f.line_offset));
        }
        let refs: Vec<oxc_pipe::DeviceFileFindings<'_>> = computed
            .iter()
            .map(|(file, syn, api, lo)| oxc_pipe::DeviceFileFindings {
                file,
                syntax: syn,
                apis: api,
                line_offset: *lo,
            })
            .collect();
        let res = oxc_pipe::build_device_issues(&refs, &req.paths);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

/// Tokenize JS matching `originality.js` `tokens(src)`. Input: raw UTF-8 JS bytes.
#[no_mangle]
pub extern "C" fn m1b_tokens(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let src = std::str::from_utf8(input).map_err(|e| format!("invalid utf8: {e}"))?;
        let toks = oxc_pipe::tokens_owned(src);
        serde_json::to_vec(&toks).map_err(|e| format!("json encode error: {e}"))
    })
}

/// Check runtime `integrity` usage (`integrityUse` parity). Input: raw UTF-8 JS bytes.
#[no_mangle]
pub extern "C" fn m1b_integrity_use(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, |input| {
        let src = std::str::from_utf8(input).map_err(|e| format!("invalid utf8: {e}"))?;
        let res = oxc_pipe::integrity_use(src);
        serde_json::to_vec(&res).map_err(|e| format!("json encode error: {e}"))
    })
}

/// M2 nonWebUpload check (`POST /v1/m2/non-web-upload`). Framed `{ path, whole }` + head bytes -> `{ bad }`.
#[no_mangle]
pub extern "C" fn m2_non_web_upload(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, archive_pipe::handle_non_web_upload)
}

/// M2 bounded inflate (`POST /v1/m2/inflate`). Framed `{ kind, want, whole, step }` + raw bytes -> binary `[u32 hdrLen][json][bytes]`.
#[no_mangle]
pub extern "C" fn m2_inflate(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, archive_pipe::handle_inflate)
}

/// M2 ZIP directory inspect (`POST /v1/m2/zip-inspect`). Raw ZIP bytes -> JSON `{ entries, dupes, conflicts, skipped, totalUncompressed }`.
#[no_mangle]
pub extern "C" fn m2_zip_inspect(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, archive_pipe::handle_zip_inspect)
}

/// M2 ZIP slice-only batch extract (`POST /v1/m2/zip-extract`). Framed `{ batchEntries }` + packed slices -> binary `[u32 hdrLen][json][bytes]`.
#[no_mangle]
pub extern "C" fn m2_zip_extract(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, archive_pipe::handle_zip_extract)
}

/// M3 compile OFAC/CSL CSV into `HCSX` v1 binary index (`POST /v1/m3/compile-index`).
#[no_mangle]
pub extern "C" fn m3_compile_index(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, sanctions_pipe::handle_compile_index)
}

/// M3 load/inspect cached `HCSX` v1 binary index in Wasm linear memory (`POST /v1/m3/load-index`).
#[no_mangle]
pub extern "C" fn m3_load_index(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, sanctions_pipe::handle_load_index)
}

/// M3 zero-alloc batch creator screening against cached or inline `HCSX` v1 index (`POST /v1/m3/screen-batch`).
#[no_mangle]
pub extern "C" fn m3_screen_batch(in_ptr: u32, in_len: u32, out_len_ptr: u32) -> u32 {
    run_m1b(in_ptr, in_len, out_len_ptr, sanctions_pipe::handle_screen_batch)
}

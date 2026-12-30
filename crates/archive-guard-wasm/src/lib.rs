use archive_guard::inflate::{InflateKind, StreamInflate};
use archive_guard::magic::non_web_upload;
use archive_guard::zip_stream::{
    find_eocd, inspect_zip_cd, parse_local_header, parse_zip64_eocd, EntryStream, METHOD_DEFLATE,
    METHOD_STORE,
};
use archive_guard::HashStream;
use crc32fast::Hasher as Crc32;
use serde::Serialize;
use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::cell::RefCell;
use std::collections::HashMap;
use std::slice;

const ALIGN: usize = 8;

struct InflateEntrySession {
    method: u16,
    expected_size: u64,
    expected_crc32: u32,
    got_size: u64,
    crc: Crc32,
    inflater: Option<StreamInflate>,
}

struct HandleRegistry {
    next_id: u32,
    entries: HashMap<u32, EntryStream>,
    hashes: HashMap<u32, HashStream>,
    inflates: HashMap<u32, InflateEntrySession>,
}

impl HandleRegistry {
    fn new() -> Self {
        Self {
            next_id: 1,
            entries: HashMap::new(),
            hashes: HashMap::new(),
            inflates: HashMap::new(),
        }
    }

    fn alloc_id(&mut self) -> u32 {
        loop {
            let id = self.next_id;
            self.next_id = self.next_id.wrapping_add(1).max(1);
            if !self.entries.contains_key(&id)
                && !self.hashes.contains_key(&id)
                && !self.inflates.contains_key(&id)
            {
                return id;
            }
        }
    }
}

thread_local! {
    static LAST_ERROR: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static HANDLES: RefCell<HandleRegistry> = RefCell::new(HandleRegistry::new());
}

fn set_last_error(msg: &str) {
    LAST_ERROR.with(|e| {
        let mut buf = e.borrow_mut();
        buf.clear();
        buf.extend_from_slice(msg.as_bytes());
    });
}

fn clear_last_error() {
    LAST_ERROR.with(|e| e.borrow_mut().clear());
}

#[inline]
fn join_u64(lo: u32, hi: u32) -> u64 {
    (lo as u64) | ((hi as u64) << 32)
}

fn read_bytes<'a>(ptr: u32, len: u32) -> Result<&'a [u8], &'static str> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr == 0 {
        return Err("null input pointer");
    }
    Ok(unsafe { slice::from_raw_parts(ptr as *const u8, len as usize) })
}

fn read_utf8<'a>(ptr: u32, len: u32) -> Result<&'a str, String> {
    let bytes = read_bytes(ptr, len).map_err(|s| s.to_string())?;
    std::str::from_utf8(bytes).map_err(|e| format!("invalid utf-8: {e}"))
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

fn write_json<T: Serialize>(val: &T, out_len_ptr: u32) -> u32 {
    match serde_json::to_vec(val) {
        Ok(vec) => write_output(&vec, out_len_ptr),
        Err(e) => {
            set_last_error(&format!("json encode error: {e}"));
            if out_len_ptr != 0 {
                unsafe { *(out_len_ptr as *mut u32) = 0 };
            }
            0
        }
    }
}

fn zero_out(out_len_ptr: u32) {
    if out_len_ptr != 0 {
        unsafe { *(out_len_ptr as *mut u32) = 0 };
    }
}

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

#[no_mangle]
pub extern "C" fn ag_find_eocd(
    tail_ptr: u32,
    tail_len: u32,
    file_size_lo: u32,
    file_size_hi: u32,
    out_len_ptr: u32,
) -> u32 {
    clear_last_error();
    let Ok(tail) = read_bytes(tail_ptr, tail_len) else {
        set_last_error("null tail pointer");
        zero_out(out_len_ptr);
        return 0;
    };
    let file_size = join_u64(file_size_lo, file_size_hi);
    match find_eocd(tail, file_size) {
        Ok(res) => write_json(&res, out_len_ptr),
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn ag_parse_zip64_eocd(
    slice_ptr: u32,
    slice_len: u32,
    file_size_lo: u32,
    file_size_hi: u32,
    eocd_off_lo: u32,
    eocd_off_hi: u32,
    out_len_ptr: u32,
) -> u32 {
    clear_last_error();
    let Ok(slice) = read_bytes(slice_ptr, slice_len) else {
        set_last_error("null slice pointer");
        zero_out(out_len_ptr);
        return 0;
    };
    let file_size = join_u64(file_size_lo, file_size_hi);
    let eocd_off = join_u64(eocd_off_lo, eocd_off_hi);
    match parse_zip64_eocd(slice, file_size, eocd_off) {
        Ok(info) => write_json(&info, out_len_ptr),
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn ag_inspect_zip_cd(
    cd_ptr: u32,
    cd_len: u32,
    expected_entries_lo: u32,
    expected_entries_hi: u32,
    file_size_lo: u32,
    file_size_hi: u32,
    max_bytes_lo: u32,
    max_bytes_hi: u32,
    out_len_ptr: u32,
) -> u32 {
    clear_last_error();
    let Ok(cd) = read_bytes(cd_ptr, cd_len) else {
        set_last_error("null cd pointer");
        zero_out(out_len_ptr);
        return 0;
    };
    let exp_raw = join_u64(expected_entries_lo, expected_entries_hi);
    let expected = if exp_raw == u64::MAX {
        None
    } else {
        Some(exp_raw)
    };
    let file_size = join_u64(file_size_lo, file_size_hi);
    let max_raw = join_u64(max_bytes_lo, max_bytes_hi);
    let max_bytes = if max_raw == u64::MAX {
        None
    } else {
        Some(max_raw)
    };
    match inspect_zip_cd(cd, expected, file_size, max_bytes) {
        Ok(res) => write_json(&res, out_len_ptr),
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn ag_parse_local_header(
    hdr_ptr: u32,
    hdr_len: u32,
    out_len_ptr: u32,
) -> u32 {
    clear_last_error();
    let Ok(hdr) = read_bytes(hdr_ptr, hdr_len) else {
        set_last_error("null header pointer");
        zero_out(out_len_ptr);
        return 0;
    };
    match parse_local_header(hdr) {
        Ok(info) => write_json(&info, out_len_ptr),
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            0
        }
    }
}

#[derive(Serialize)]
struct NonWebCheckResult {
    ok: bool,
    reason: Option<String>,
}

#[no_mangle]
pub extern "C" fn ag_non_web_upload(
    head_ptr: u32,
    head_len: u32,
    path_ptr: u32,
    path_len: u32,
    whole: u32,
    out_len_ptr: u32,
) -> u32 {
    clear_last_error();
    let Ok(head) = read_bytes(head_ptr, head_len) else {
        set_last_error("null head pointer");
        zero_out(out_len_ptr);
        return 0;
    };
    let path = match read_utf8(path_ptr, path_len) {
        Ok(s) => s,
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            return 0;
        }
    };
    let reason = non_web_upload(head, path, whole != 0);
    write_json(
        &NonWebCheckResult {
            ok: reason.is_none(),
            reason,
        },
        out_len_ptr,
    )
}

#[no_mangle]
pub extern "C" fn ag_entry_stream_new(
    method: u32,
    expected_lo: u32,
    expected_hi: u32,
    expected_crc32: u32,
    check_non_web: u32,
    path_ptr: u32,
    path_len: u32,
) -> u32 {
    clear_last_error();
    let path = match read_utf8(path_ptr, path_len) {
        Ok(s) => s.to_string(),
        Err(e) => {
            set_last_error(&e);
            return 0;
        }
    };
    let Ok(method16) = u16::try_from(method) else {
        set_last_error("invalid compression method");
        return 0;
    };
    let expected_size = join_u64(expected_lo, expected_hi);
    let stream = match EntryStream::new(
        method16,
        expected_size,
        expected_crc32,
        check_non_web != 0,
        path,
    ) {
        Ok(s) => s,
        Err(e) => {
            set_last_error(&e);
            return 0;
        }
    };
    HANDLES.with(|reg| {
        let mut r = reg.borrow_mut();
        let id = r.alloc_id();
        r.entries.insert(id, stream);
        id
    })
}

#[no_mangle]
pub extern "C" fn ag_entry_stream_push(handle: u32, chunk_ptr: u32, chunk_len: u32) -> i32 {
    clear_last_error();
    let Ok(chunk) = read_bytes(chunk_ptr, chunk_len) else {
        set_last_error("null chunk pointer");
        return -1;
    };
    HANDLES.with(|reg| {
        let mut r = reg.borrow_mut();
        let Some(stream) = r.entries.get_mut(&handle) else {
            set_last_error("invalid entry stream handle");
            return -1;
        };
        match stream.push(chunk) {
            Ok(()) => 0,
            Err(e) => {
                set_last_error(&e);
                -1
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn ag_entry_stream_finish(handle: u32, out_len_ptr: u32) -> u32 {
    clear_last_error();
    let stream = HANDLES.with(|reg| reg.borrow_mut().entries.remove(&handle));
    let Some(stream) = stream else {
        set_last_error("invalid entry stream handle");
        zero_out(out_len_ptr);
        return 0;
    };
    match stream.finish() {
        Ok(res) => write_json(&res, out_len_ptr),
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn ag_entry_stream_free(handle: u32) {
    HANDLES.with(|reg| {
        reg.borrow_mut().entries.remove(&handle);
    });
}

#[no_mangle]
pub extern "C" fn ag_hash_stream_new(check_non_web: u32, path_ptr: u32, path_len: u32) -> u32 {
    clear_last_error();
    let path = match read_utf8(path_ptr, path_len) {
        Ok(s) => s.to_string(),
        Err(e) => {
            set_last_error(&e);
            return 0;
        }
    };
    let stream = HashStream::new(check_non_web != 0, path);
    HANDLES.with(|reg| {
        let mut r = reg.borrow_mut();
        let id = r.alloc_id();
        r.hashes.insert(id, stream);
        id
    })
}

#[no_mangle]
pub extern "C" fn ag_hash_stream_push(handle: u32, chunk_ptr: u32, chunk_len: u32) -> i32 {
    clear_last_error();
    let Ok(chunk) = read_bytes(chunk_ptr, chunk_len) else {
        set_last_error("null chunk pointer");
        return -1;
    };
    HANDLES.with(|reg| {
        let mut r = reg.borrow_mut();
        let Some(stream) = r.hashes.get_mut(&handle) else {
            set_last_error("invalid hash stream handle");
            return -1;
        };
        match stream.push(chunk) {
            Ok(()) => 0,
            Err(e) => {
                set_last_error(&e);
                -1
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn ag_hash_stream_finish(handle: u32, out_len_ptr: u32) -> u32 {
    clear_last_error();
    let stream = HANDLES.with(|reg| reg.borrow_mut().hashes.remove(&handle));
    let Some(stream) = stream else {
        set_last_error("invalid hash stream handle");
        zero_out(out_len_ptr);
        return 0;
    };
    let res = stream.finish();
    write_json(&res, out_len_ptr)
}

#[no_mangle]
pub extern "C" fn ag_hash_stream_free(handle: u32) {
    HANDLES.with(|reg| {
        reg.borrow_mut().hashes.remove(&handle);
    });
}

#[no_mangle]
pub extern "C" fn ag_inflate_entry_new(
    method: u32,
    expected_lo: u32,
    expected_hi: u32,
    expected_crc32: u32,
) -> u32 {
    clear_last_error();
    let Ok(method16) = u16::try_from(method) else {
        set_last_error("invalid compression method");
        return 0;
    };
    let expected_size = join_u64(expected_lo, expected_hi);
    let inflater = match method16 {
        METHOD_STORE => None,
        METHOD_DEFLATE => Some(StreamInflate::with_options(
            InflateKind::RawDeflate,
            Some(expected_size.saturating_add(1)),
            true,
        )),
        other => {
            set_last_error(&format!("unsupported zip compression method {other}"));
            return 0;
        }
    };
    let sess = InflateEntrySession {
        method: method16,
        expected_size,
        expected_crc32,
        got_size: 0,
        crc: Crc32::new(),
        inflater,
    };
    HANDLES.with(|reg| {
        let mut r = reg.borrow_mut();
        let id = r.alloc_id();
        r.inflates.insert(id, sess);
        id
    })
}

#[no_mangle]
pub extern "C" fn ag_inflate_entry_chunked(
    handle: u32,
    in_ptr: u32,
    in_len: u32,
    out_len_ptr: u32,
) -> u32 {
    clear_last_error();
    let Ok(chunk) = read_bytes(in_ptr, in_len) else {
        set_last_error("null input chunk pointer");
        zero_out(out_len_ptr);
        return 0;
    };
    let res = HANDLES.with(|reg| -> Result<Vec<u8>, String> {
        let mut r = reg.borrow_mut();
        let sess = r
            .inflates
            .get_mut(&handle)
            .ok_or_else(|| "invalid inflate handle".to_string())?;
        let mut out = Vec::new();
        if sess.method == METHOD_STORE {
            sess.got_size = sess.got_size.saturating_add(chunk.len() as u64);
            if sess.got_size > sess.expected_size {
                return Err(format!(
                    "entry unpacks to more than {} bytes",
                    sess.expected_size
                ));
            }
            sess.crc.update(chunk);
            out.extend_from_slice(chunk);
            return Ok(out);
        }
        let inf = sess
            .inflater
            .as_mut()
            .ok_or_else(|| "missing inflater".to_string())?;
        let expected_size = sess.expected_size;
        let got_size = &mut sess.got_size;
        let crc = &mut sess.crc;
        inf.push(chunk, &mut |plain| {
            *got_size = got_size.saturating_add(plain.len() as u64);
            if *got_size > expected_size {
                return Err(format!(
                    "entry unpacks to more than {expected_size} bytes"
                ));
            }
            crc.update(plain);
            out.extend_from_slice(plain);
            Ok(())
        })?;
        Ok(out)
    });
    match res {
        Ok(bytes) => write_output(&bytes, out_len_ptr),
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn ag_inflate_entry_finish(handle: u32, out_len_ptr: u32) -> u32 {
    clear_last_error();
    let sess = HANDLES.with(|reg| reg.borrow_mut().inflates.remove(&handle));
    let Some(mut sess) = sess else {
        set_last_error("invalid inflate handle");
        zero_out(out_len_ptr);
        return 0;
    };
    let res = (|| -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        if let Some(mut inf) = sess.inflater.take() {
            let expected_size = sess.expected_size;
            let got_size = &mut sess.got_size;
            let crc = &mut sess.crc;
            inf.finish(&mut |plain| {
                *got_size = got_size.saturating_add(plain.len() as u64);
                if *got_size > expected_size {
                    return Err(format!(
                        "entry unpacks to more than {expected_size} bytes"
                    ));
                }
                crc.update(plain);
                out.extend_from_slice(plain);
                Ok(())
            })?;
        }
        if sess.got_size != sess.expected_size {
            return Err(format!(
                "entry unpacks to {} bytes, not {} bytes",
                sess.got_size, sess.expected_size
            ));
        }
        let actual_crc = sess.crc.finalize();
        if actual_crc != sess.expected_crc32 {
            return Err(format!(
                "zip CRC32 mismatch (got {actual_crc:#010x}, expected {:#010x})",
                sess.expected_crc32
            ));
        }
        Ok(out)
    })();
    match res {
        Ok(bytes) => write_output(&bytes, out_len_ptr),
        Err(e) => {
            set_last_error(&e);
            zero_out(out_len_ptr);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn ag_inflate_entry_free(handle: u32) {
    HANDLES.with(|reg| {
        reg.borrow_mut().inflates.remove(&handle);
    });
}

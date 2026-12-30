use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}_{}_{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct MockState {
    plan_files: Vec<Value>,
    puts: HashMap<String, Vec<u8>>,
    committed: bool,
    clean_flag: Option<bool>,
}

fn read_http_request(stream: &mut std::net::TcpStream) -> Option<(String, String, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut tmp).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }
    let header_str = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = header_str.lines();
    let first = lines.next()?.to_string();
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse().unwrap_or(0);
            }
        }
    }
    while buf.len() < header_end + content_len {
        let n = stream.read(&mut tmp).ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = buf[header_end..header_end + content_len].to_vec();
    Some((method, target, body))
}

fn send_json_response(stream: &mut std::net::TcpStream, status: u16, val: Value) {
    let body = val.to_string();
    let resp = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn extract_query_param(target: &str, key: &str) -> Option<String> {
    let (_, q) = target.split_once('?')?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(
                    url::form_urlencoded::parse(format!("x={v}").as_bytes())
                        .next()
                        .map(|(_, val)| val.into_owned())
                        .unwrap_or_else(|| v.to_string()),
                );
            }
        }
    }
    None
}

#[test]
fn cli_sync_uploads_against_mock_http_server_and_skips_unchanged() {
    let dir = TempDir::new("hc_sync_ok");
    std::fs::create_dir_all(dir.0.join("assets")).unwrap();
    std::fs::create_dir_all(dir.0.join("node_modules")).unwrap();
    std::fs::write(dir.0.join("index.html"), b"<!doctype html><canvas></canvas>").unwrap();
    std::fs::write(dir.0.join("assets/app.js"), b"console.log('hi');").unwrap();
    std::fs::write(dir.0.join("assets/unchanged.bin"), b"BIN0123456789").unwrap();
    std::fs::write(dir.0.join(".DS_Store"), b"junk").unwrap();
    std::fs::write(dir.0.join("node_modules/pkg.js"), b"ignored").unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let state = Arc::new(Mutex::new(MockState::default()));
    let state_bg = Arc::clone(&state);

    let srv = std::thread::spawn(move || {
        // Expect 1 plan + 2 puts + 1 commit = 4 connections
        for _ in 0..4 {
            let (mut stream, _) = listener.accept().unwrap();
            let Some((method, target, body)) = read_http_request(&mut stream) else {
                continue;
            };
            if method == "POST" && target.ends_with("/plan") {
                let req: Value = serde_json::from_slice(&body).unwrap();
                let files = req["files"].as_array().unwrap().clone();
                let mut st = state_bg.lock().unwrap();
                st.plan_files = files;
                send_json_response(
                    &mut stream,
                    200,
                    json!({
                        "upload": ["index.html", "assets/app.js"],
                        "skip": ["assets/unchanged.bin"],
                        "delete": ["old.js"],
                        "rejected": [],
                        "bytes_to_upload": 51,
                        "max_concurrency": 2
                    }),
                );
            } else if method == "PUT" {
                let path = extract_query_param(&target, "path").unwrap();
                state_bg.lock().unwrap().puts.insert(path, body);
                send_json_response(&mut stream, 200, json!({ "ok": true }));
            } else if method == "POST" && target.ends_with("/commit") {
                let req: Value = serde_json::from_slice(&body).unwrap();
                let mut st = state_bg.lock().unwrap();
                st.committed = true;
                st.clean_flag = req["clean"].as_bool();
                send_json_response(
                    &mut stream,
                    200,
                    json!({
                        "complete": true,
                        "missing": [],
                        "differs": [],
                        "removed": ["old.js"],
                        "next": "Done."
                    }),
                );
            } else {
                send_json_response(&mut stream, 404, json!({ "error": "not found" }));
            }
        }
    });

    let bin = env!("CARGO_BIN_EXE_hearthcade");
    let url = format!("http://{addr}/api/upload/test_secret_token");
    let output = Command::new(bin)
        .args(["sync", dir.0.to_str().unwrap(), &url, "--clean"])
        .output()
        .unwrap();

    srv.join().unwrap();

    assert!(
        output.status.success(),
        "cli failed: stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    let st = state.lock().unwrap();
    let plan_paths: Vec<&str> = st
        .plan_files
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(
        plan_paths,
        vec!["assets/app.js", "assets/unchanged.bin", "index.html"]
    );
    assert_eq!(
        st.puts.get("index.html").map(|v| v.as_slice()),
        Some(b"<!doctype html><canvas></canvas>".as_slice())
    );
    assert_eq!(
        st.puts.get("assets/app.js").map(|v| v.as_slice()),
        Some(b"console.log('hi');".as_slice())
    );
    assert!(!st.puts.contains_key("assets/unchanged.bin"));
    assert!(st.committed);
    assert_eq!(st.clean_flag, Some(true));
}

#[test]
fn cli_sync_refuses_disguised_executable_locally_before_plan() {
    let dir = TempDir::new("hc_sync_bad");
    std::fs::write(dir.0.join("index.html"), b"<!doctype html>").unwrap();
    std::fs::write(dir.0.join("evil.bin"), b"MZ\x90\x00\x03\x00\x00\x00").unwrap();

    let bin = env!("CARGO_BIN_EXE_hearthcade");
    // Unreachable port: if local preflight fails before network, it won't even touch HTTP
    let output = Command::new(bin)
        .args([
            "sync",
            dir.0.to_str().unwrap(),
            "http://127.0.0.1:9/api/upload/tok",
        ])
        .output()
        .unwrap();

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("evil.bin") && stderr.contains("Windows program"),
        "expected local archive-guard refusal, got stderr: {stderr}"
    );
}

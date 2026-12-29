use crate::auth::http_agent;
use crate::config::{user_agent, CliError};
use archive_guard::asset_path::is_skip_path;
use archive_guard::hash::Sha256Hasher;
use archive_guard::magic::{non_web_tail, non_web_upload, TailRing, UPLOAD_HEAD};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use unicode_normalization::UnicodeNormalization;
use ureq::SendBody;
use walkdir::WalkDir;

#[derive(Debug, Clone)]
pub struct LocalFile {
    pub full: PathBuf,
    pub path: String,
    pub size: u64,
    pub sha: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ManifestEntry<'a> {
    pub path: &'a str,
    pub size: u64,
    pub sha: &'a str,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RejectedEntry {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlanResponse {
    pub upload: Vec<String>,
    pub skip: Vec<String>,
    pub delete: Vec<String>,
    #[serde(default)]
    pub rejected: Vec<RejectedEntry>,
    pub bytes_to_upload: u64,
    pub max_concurrency: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommitResponse {
    pub complete: bool,
    #[serde(default)]
    pub missing: Vec<String>,
    #[serde(default)]
    pub differs: Vec<String>,
    #[serde(default)]
    pub removed: Vec<String>,
    #[serde(default)]
    pub next: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SyncOutcome {
    pub files: usize,
    pub uploaded: usize,
    pub next: Option<String>,
}

pub fn redact_upload_url(url: &str) -> String {
    let base = url.split('?').next().unwrap_or(url);
    if let Some(idx) = base.find("/api/upload/") {
        let after = &base[idx + "/api/upload/".len()..];
        let tail = after.find('/').map(|k| &after[k..]).unwrap_or("");
        return format!("{}/api/upload/…{tail}", &base[..idx]);
    }
    base.to_string()
}

pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub fn walk_folder(folder: &Path) -> Result<Vec<(PathBuf, String)>, CliError> {
    let mut out = Vec::new();
    let it = WalkDir::new(folder).follow_links(false).into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        let Ok(rel) = e.path().strip_prefix(folder) else {
            return false;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        !is_skip_path(&rel_str)
    });

    for entry in it {
        let entry = entry.map_err(|e| CliError::new(format!("Could not walk {}: {e}", folder.display())))?;
        if entry.file_type().is_file() {
            let rel = entry
                .path()
                .strip_prefix(folder)
                .map_err(|e| CliError::new(format!("Invalid relative path: {e}")))?;
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if !is_skip_path(&rel_str) {
                out.push((entry.path().to_path_buf(), rel_str));
            }
        }
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(out)
}

/// Streams a single file to compute size, SHA-256, and `archive-guard` non-web preflight in constant RAM.
pub fn inspect_local_file(full: &Path, rel_path: &str) -> Result<LocalFile, CliError> {
    let mut file = File::open(full)
        .map_err(|e| CliError::new(format!("Could not read {}: {e}", full.display())))?;
    let meta = file
        .metadata()
        .map_err(|e| CliError::new(format!("Could not stat {}: {e}", full.display())))?;
    let size = meta.len();

    let mut hasher = Sha256Hasher::new();
    let mut head = Vec::new();
    let mut tail = TailRing::new();
    let mut buf = [0u8; 65_536];
    let mut head_checked = false;

    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| CliError::new(format!("Could not read {}: {e}", full.display())))?;
        if n == 0 {
            break;
        }
        let chunk = &buf[..n];
        hasher.update(chunk);
        if !head_checked && head.len() < UPLOAD_HEAD {
            let take = n.min(UPLOAD_HEAD - head.len());
            head.extend_from_slice(&chunk[..take]);
            if head.len() >= UPLOAD_HEAD {
                head_checked = true;
                if let Some(reason) = non_web_upload(&head, rel_path, false) {
                    return Err(CliError::new(format!(
                        "refused  {rel_path}: {reason}"
                    )));
                }
            }
        }
        tail.update(chunk);
    }

    if !head_checked {
        let whole = size < UPLOAD_HEAD as u64;
        if let Some(reason) = non_web_upload(&head, rel_path, whole) {
            return Err(CliError::new(format!("refused  {rel_path}: {reason}")));
        }
    }
    if let Some(tail_reason) = non_web_tail(tail.as_slice()) {
        return Err(CliError::new(format!(
            "refused  {rel_path}: {tail_reason}"
        )));
    }

    Ok(LocalFile {
        full: full.to_path_buf(),
        path: rel_path.to_string(),
        size,
        sha: hasher.finalize_hex(),
    })
}

fn post_json(agent: &ureq::Agent, url: &str, body: &Value) -> Result<Value, CliError> {
    let mut attempt = 0u32;
    loop {
        let resp = agent
            .post(url)
            .header("content-type", "application/json")
            .header("user-agent", &user_agent())
            .send_json(body);

        match resp {
            Ok(mut r) => {
                let status = r.status().as_u16();
                let txt = r.body_mut().read_to_string().unwrap_or_default();
                if (200..300).contains(&status) {
                    return serde_json::from_str(&txt)
                        .map_err(|e| CliError::new(format!("Invalid JSON from server: {e}")));
                }
                let retryable = (status == 409 && !txt.contains("stale_plan")) || status >= 500;
                if retryable && attempt < 3 {
                    std::thread::sleep(Duration::from_millis(1000 * (1u64 << attempt)));
                    attempt += 1;
                    continue;
                }
                let snippet: String = txt.chars().take(400).collect();
                return Err(CliError::new(format!(
                    "POST {} failed ({status}): {snippet}",
                    redact_upload_url(url)
                )));
            }
            Err(e) => {
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(1000 * (1u64 << attempt)));
                    attempt += 1;
                    continue;
                }
                return Err(CliError::new(format!(
                    "POST {} failed (0): {e}",
                    redact_upload_url(url)
                )));
            }
        }
    }
}

fn put_file_stream(agent: &ureq::Agent, url: &str, file_path: &Path, size: u64) -> Result<(), CliError> {
    for attempt in 0..3u32 {
        let file = File::open(file_path)
            .map_err(|e| CliError::new(format!("Could not open {}: {e}", file_path.display())))?;
        let resp = agent
            .put(url)
            .header("content-length", &size.to_string())
            .header("user-agent", &user_agent())
            .config()
            .timeout_global(None)
            .timeout_send_body(None)
            .timeout_connect(Some(Duration::from_secs(15)))
            .timeout_recv_response(Some(Duration::from_secs(120)))
            .build()
            .send(SendBody::from_owned_reader(file));
        match resp {
            Ok(mut r) => {
                let status = r.status().as_u16();
                if (200..300).contains(&status) {
                    let _ = r.body_mut().read_to_string();
                    return Ok(());
                }
                let txt = r.body_mut().read_to_string().unwrap_or_default();
                let snippet: String = txt.chars().take(400).collect();
                if attempt < 2 && ((status == 409 && !txt.contains("stale_plan")) || status >= 500) {
                    std::thread::sleep(Duration::from_millis(1500 * (1u64 << attempt)));
                    continue;
                }
                return Err(CliError::new(format!(
                    "PUT {} failed ({status}): {snippet}",
                    redact_upload_url(url)
                )));
            }
            Err(e) => {
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(1500 * (1u64 << attempt)));
                    continue;
                }
                return Err(CliError::new(format!(
                    "PUT {} failed (0): {e}",
                    redact_upload_url(url)
                )));
            }
        }
    }
    unreachable!()
}

pub fn sync_folder(
    folder: &Path,
    base_url: &str,
    clean: bool,
    require_index_html: bool,
    extra: &[(PathBuf, String)],
) -> Result<SyncOutcome, CliError> {
    let base = base_url.trim_end_matches('/');
    let mut raw_list = walk_folder(folder)?;
    raw_list.extend(extra.iter().cloned());

    if raw_list.is_empty() {
        return Err(CliError::new(format!("No files in {}.", folder.display())));
    }
    if require_index_html && !raw_list.iter().any(|(_, p)| p == "index.html") {
        return Err(CliError::new(format!(
            "{} has no index.html at its top. Point deploy at the folder the engine exported (the one with index.html).",
            folder.display()
        )));
    }

    // Parallel SHA-256 + archive-guard nonWebContent/nonWebTail preflight via rayon
    let files: Vec<LocalFile> = raw_list
        .par_iter()
        .map(|(full, rel)| inspect_local_file(full, rel))
        .collect::<Result<Vec<_>, _>>()?;

    let manifest: Vec<ManifestEntry<'_>> = files
        .iter()
        .map(|f| ManifestEntry {
            path: &f.path,
            size: f.size,
            sha: &f.sha,
        })
        .collect();
    let plan_body = json!({ "files": manifest, "clean": clean });

    let agent = http_agent();
    let plan_val = post_json(&agent, &format!("{base}/plan"), &plan_body)?;
    let plan: PlanResponse = serde_json::from_value(plan_val)
        .map_err(|e| CliError::new(format!("Invalid /plan response: {e}")))?;

    for r in &plan.rejected {
        eprintln!("refused  {}: {}", r.path, r.reason);
    }
    println!(
        "{} files: {} to upload ({:.1} MB), {} unchanged, {} to delete.",
        files.len(),
        plan.upload.len(),
        (plan.bytes_to_upload as f64) / 1_048_576.0,
        plan.skip.len(),
        plan.delete.len()
    );

    // Build NFC + exact lookup map
    let mut by_path: HashMap<String, &LocalFile> = HashMap::with_capacity(files.len() * 2);
    for f in &files {
        let nfc: String = f.path.nfc().collect();
        by_path.insert(nfc, f);
        by_path.insert(f.path.clone(), f);
    }

    let total_to_upload = plan.upload.len();
    let workers = plan.max_concurrency.unwrap_or(4).max(1).min(total_to_upload.max(1));
    let queue = Mutex::new(VecDeque::from(plan.upload.clone()));
    let done = AtomicUsize::new(0);
    let first_err: Mutex<Option<CliError>> = Mutex::new(None);

    if total_to_upload > 0 {
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| loop {
                    if first_err.lock().unwrap().is_some() {
                        break;
                    }
                    let next_path = queue.lock().unwrap().pop_front();
                    let Some(path) = next_path else {
                        break;
                    };
                    let nfc_path: String = path.nfc().collect();
                    let Some(&f) = by_path.get(&path).or_else(|| by_path.get(&nfc_path)) else {
                        println!(
                            "skipped  {path}: the server asked for a file this folder does not have"
                        );
                        continue;
                    };
                    let put_url = format!(
                        "{base}?path={}&sha={}",
                        encode_uri_component(&path),
                        f.sha
                    );
                    if let Err(e) = put_file_stream(&agent, &put_url, &f.full, f.size) {
                        let mut guard = first_err.lock().unwrap();
                        if guard.is_none() {
                            *guard = Some(e);
                        }
                        break;
                    }
                    let n = done.fetch_add(1, Ordering::SeqCst) + 1;
                    println!("[{n}/{total_to_upload}] {path}");
                });
            }
        });
    }

    if let Some(e) = first_err.into_inner().unwrap() {
        return Err(e);
    }

    let commit_val = post_json(&agent, &format!("{base}/commit"), &plan_body)?;
    let end: CommitResponse = serde_json::from_value(commit_val)
        .map_err(|e| CliError::new(format!("Invalid /commit response: {e}")))?;
    if !end.removed.is_empty() {
        println!("deleted  {}", end.removed.join(", "));
    }
    if !end.complete {
        let miss = if end.missing.is_empty() {
            "-".to_string()
        } else {
            end.missing.join(", ")
        };
        let diff = if end.differs.is_empty() {
            "-".to_string()
        } else {
            end.differs.join(", ")
        };
        return Err(CliError::new(format!(
            "The upload is not complete: missing {miss}; differs {diff}"
        )));
    }

    Ok(SyncOutcome {
        files: files.len(),
        uploaded: total_to_upload,
        next: end.next,
    })
}

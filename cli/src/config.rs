use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::path::{Component, Path, PathBuf};

pub const VERSION: &str = "1.0.2";
pub const CONFIG_FILE: &str = "hearthcade.json";

#[derive(Debug)]
pub struct CliError {
    pub message: String,
}

impl CliError {
    pub fn new(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
        }
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CliError {}

pub fn user_agent() -> String {
    format!("hearthcade-cli/{VERSION} (rust {})", std::env::consts::OS)
}

pub fn origin() -> String {
    std::env::var("HEARTHCADE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "https://hearthcade.com".to_string())
        .trim_end_matches('/')
        .to_string()
}

pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("USERPROFILE") {
            return PathBuf::from(p);
        }
        if let Some(p) = std::env::var_os("HOME") {
            return PathBuf::from(p);
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(p) = std::env::var_os("HOME") {
            return PathBuf::from(p);
        }
        if let Some(p) = std::env::var_os("USERPROFILE") {
            return PathBuf::from(p);
        }
    }
    PathBuf::from(".")
}

pub fn auth_file() -> PathBuf {
    let base = std::env::var_os("HEARTHCADE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".config").join("hearthcade"));
    base.join("auth.json")
}

pub const BUILD_DIRS: &[(&str, &str)] = &[
    ("unity", "Build/WebGL"),
    ("godot", "build/web"),
    ("cocos", "build/web-mobile"),
    ("construct", "export"),
    ("gamemaker", "export"),
    ("defold", "build/default"),
    ("playcanvas", "build"),
    ("rpgmaker", "www"),
    ("laya", "release/web"),
    ("gdevelop", "export"),
    ("emscripten", "build"),
    ("bevy", "dist"),
];

pub fn build_dir_for_engine(engine: &str) -> Option<&'static str> {
    BUILD_DIRS
        .iter()
        .find(|&&(id, _)| id == engine)
        .map(|&(_, dir)| dir)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HearthcadeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<String>,
    #[serde(skip)]
    pub dir: PathBuf,
}

pub fn read_config(config_flag: Option<&str>) -> HearthcadeConfig {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let file = match config_flag {
        Some(p) => cwd.join(p),
        None => cwd.join(CONFIG_FILE),
    };
    let dir = file.parent().unwrap_or(&cwd).to_path_buf();
    if let Ok(raw) = std::fs::read_to_string(&file) {
        if let Ok(mut cfg) = serde_json::from_str::<HearthcadeConfig>(&raw) {
            cfg.dir = dir;
            return cfg;
        }
    }
    HearthcadeConfig {
        dir,
        ..Default::default()
    }
}

pub fn project_of(flag_project: Option<&str>, cfg: &HearthcadeConfig) -> Result<String, CliError> {
    if let Some(p) = flag_project.filter(|s| !s.is_empty()) {
        return Ok(p.to_string());
    }
    if let Ok(p) = std::env::var("HEARTHCADE_PROJECT") {
        if !p.is_empty() {
            return Ok(p);
        }
    }
    if let Some(p) = &cfg.project {
        if !p.is_empty() {
            return Ok(p.clone());
        }
    }
    Err(CliError::new(format!(
        "Which project? Pass --project <id or slug>, or run init in this folder first (it writes {CONFIG_FILE})."
    )))
}

/// Exact parity with `hearthcade.mjs:insideFolder`.
/// True for a relative path that stays inside `root` (no drive, no leading slash, no `..` that climbs out).
pub fn inside_folder(target: &str, root: &Path) -> bool {
    if target.is_empty() || target.contains('\0') {
        return false;
    }
    if target.starts_with('/') || target.starts_with('\\') {
        return false;
    }
    let bytes = target.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    let p = Path::new(target);
    if p.is_absolute() {
        return false;
    }
    let mut depth: i32 = 0;
    for comp in p.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => return false,
            Component::CurDir => {}
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
            }
            Component::Normal(_) => depth += 1,
        }
    }
    let joined = root.join(p);
    joined.starts_with(root) && depth > 0
}

/// Exact parity with `hearthcade.mjs:reportLines`.
pub fn report_lines(r: &Value) -> Vec<String> {
    let version = r
        .get("version")
        .and_then(|v| v.as_i64().map(|n| n.to_string()).or_else(|| v.as_str().map(String::from)))
        .unwrap_or_else(|| "?".to_string());
    let verification = r
        .get("verification")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let summary = r
        .pointer("/report/summary")
        .and_then(|v| v.as_str())
        .or_else(|| r.get("stage").and_then(|v| v.as_str()))
        .unwrap_or("");
    let suffix = if summary.is_empty() {
        String::new()
    } else {
        format!(": {summary}")
    };
    let mut out = vec![format!("Version {version}: verification {verification}{suffix}")];

    if let Some(checks) = r.pointer("/report/checks").and_then(|v| v.as_array()) {
        for c in checks {
            if c.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                let label = c.get("label").and_then(|v| v.as_str()).unwrap_or("");
                let detail = c.get("detail").and_then(|v| v.as_str()).unwrap_or("");
                let hint = c.get("hint").and_then(|v| v.as_str()).unwrap_or("");
                let mut line = format!("  failed  {label}");
                if !detail.is_empty() {
                    line.push_str(&format!(": {detail}"));
                }
                if !hint.is_empty() {
                    line.push_str(&format!("\n          fix: {hint}"));
                }
                out.push(line);
            }
        }
    }

    if let Some(reqs) = r
        .get("platform_requirements_unmet")
        .and_then(|v| v.as_array())
    {
        for p in reqs {
            if let Some(s) = p.as_str() {
                out.push(format!("  needed  {s}"));
            }
        }
    }

    if let Some(missing) = r.get("metadata_missing").and_then(|v| v.as_array()) {
        for m in missing {
            let txt = if let Some(s) = m.as_str() {
                s.to_string()
            } else if let Some(f) = m.get("field").and_then(|v| v.as_str()) {
                f.to_string()
            } else {
                m.to_string()
            };
            out.push(format!("  listing {txt}"));
        }
    }

    out
}

use unicode_normalization::UnicodeNormalization;

pub const MAX_PATH: usize = 260;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Br,
    Gzip,
}

impl Encoding {
    pub fn as_str(self) -> &'static str {
        match self {
            Encoding::Br => "br",
            Encoding::Gzip => "gzip",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetPath {
    pub ext: String,
    pub encoding: Option<Encoding>,
    pub content_type: &'static str,
    pub allowed: bool,
}

pub fn content_type_for(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "html" | "htm" => "text/html",
        "js" | "mjs" | "cjs" => "text/javascript",
        "css" => "text/css",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "importmap" => "application/importmap+json",
        "txt" | "ini" | "ron" | "toml" | "wgsl" | "glsl" | "vert" | "frag" | "vs" | "fs" => {
            "text/plain"
        }
        "md" => "text/markdown",
        "xml" => "application/xml",
        "csv" => "text/csv",
        "yaml" | "yml" => "text/yaml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "ktx" => "image/ktx",
        "ktx2" => "image/ktx2",
        "exr" => "image/x-exr",
        "wasm" => "application/wasm",
        "glb" => "model/gltf-binary",
        "gltf" => "model/gltf+json",
        "obj" => "model/obj",
        "mtl" => "model/mtl",
        "stl" => "model/stl",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "caf" => "audio/x-caf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => return None,
    })
}

pub fn is_allowed_ext(ext: &str) -> bool {
    matches!(
        ext,
        // web
        "html" | "htm" | "js" | "mjs" | "cjs" | "css" | "json" | "webmanifest" | "importmap" | "map"
            | "txt" | "md" | "xml" | "csv" | "ini" | "yaml" | "yml" | "ron" | "toml" | "svg"
        // binary
            | "wasm" | "data" | "pck" | "bin" | "mem" | "unityweb" | "bundle" | "catalog" | "hash"
            | "asset" | "pak" | "dat" | "unx" | "ccon" | "cconb" | "arcd" | "arci" | "dmanifest"
            | "projectc" | "der" | "meta"
        // models
            | "glb" | "gltf" | "obj" | "mtl" | "fbx" | "stl" | "ply" | "vox" | "lmat" | "lm"
            | "ls" | "lh" | "lani" | "lav" | "ltc" | "sk" | "atlas" | "skel" | "plist" | "fnt"
            | "dbbin" | "dbmv" | "effect" | "pmtl" | "exml" | "tmx" | "tmj" | "tsx" | "efkefc"
        // images
            | "png" | "jpg" | "jpeg" | "webp" | "gif" | "avif" | "ico" | "bmp" | "ktx" | "ktx2"
            | "basis" | "dds" | "hdr" | "exr" | "astc" | "pvr" | "pkm" | "etc"
        // media
            | "mp3" | "ogg" | "oga" | "opus" | "wav" | "m4a" | "aac" | "flac" | "caf" | "mp4"
            | "webm" | "woff" | "woff2" | "ttf" | "otf"
        // rpgmaker
            | "png_" | "ogg_" | "m4a_" | "rpgmvp" | "rpgmvo" | "rpgmvm"
        // shaders
            | "wgsl" | "glsl" | "vert" | "frag" | "vs" | "fs"
    )
}

pub fn is_text_ext(ext: &str) -> bool {
    matches!(
        ext,
        "html"
            | "htm"
            | "js"
            | "mjs"
            | "cjs"
            | "css"
            | "json"
            | "webmanifest"
            | "importmap"
            | "map"
            | "txt"
            | "md"
            | "xml"
            | "csv"
            | "ini"
            | "yaml"
            | "yml"
            | "ron"
            | "toml"
            | "svg"
            | "wgsl"
            | "glsl"
    )
}

fn last_ext(name: &str) -> String {
    let Some(dot) = name.rfind('.') else {
        return String::new();
    };
    let tail = &name[dot + 1..];
    if tail.is_empty() || !tail.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return String::new();
    }
    tail.to_ascii_lowercase()
}

fn strip_numbered_ext(ext: &str) -> &str {
    for prefix in ["arcd", "arci", "dmanifest", "projectc", "der"] {
        if let Some(rest) = ext.strip_prefix(prefix) {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                return prefix;
            }
        }
    }
    ext
}

pub fn parse_asset_path(path: &str) -> AssetPath {
    let mut name = path.rsplit('/').next().unwrap_or("");
    let mut encoding = None;
    let outer = last_ext(name);
    if outer == "br" || outer == "gz" {
        encoding = Some(if outer == "br" {
            Encoding::Br
        } else {
            Encoding::Gzip
        });
        name = &name[..name.len() - (outer.len() + 1)];
    }
    let raw_ext = last_ext(name);
    let ext = strip_numbered_ext(&raw_ext).to_string();
    let allowed = !ext.is_empty()
        && is_allowed_ext(&ext)
        && !(encoding.is_some() && (ext == "br" || ext == "gz"));
    let content_type = content_type_for(&ext).unwrap_or(if allowed {
        "application/octet-stream"
    } else {
        ""
    });
    AssetPath {
        ext,
        encoding,
        content_type,
        allowed,
    }
}

fn is_safe_char(c: char) -> bool {
    if c.is_ascii() {
        matches!(
            c,
            'a'..='z'
                | 'A'..='Z'
                | '0'..='9'
                | '.'
                | '_'
                | '-'
                | '/'
                | '@'
                | '+'
                | ' '
                | '('
                | ')'
                | '['
                | ']'
                | '~'
                | ','
                | '!'
                | '\''
                | '&'
                | '='
                | '$'
                | '^'
                | '{'
                | '}'
        )
    } else {
        c.is_alphanumeric() || unicode_normalization::char::is_combining_mark(c)
    }
}

fn is_junk_segment(s: &str) -> bool {
    s.eq_ignore_ascii_case("__MACOSX")
        || s.eq_ignore_ascii_case("thumbs.db")
        || s.eq_ignore_ascii_case("desktop.ini")
}

/// Normalises a bundle path matching `src/asset-path.js:cleanAssetPath`; returns None if not allowed.
pub fn clean_asset_path(raw: &str) -> Option<String> {
    let replaced = raw.replace('\\', "/");
    // JS: .replace(/^\.?\/+/, '')
    let trimmed = if let Some(rest) = replaced.strip_prefix("./") {
        rest.trim_start_matches('/')
    } else {
        replaced.trim_start_matches('/')
    };
    let p: String = trimmed.nfc().collect();
    if p.is_empty() || p.encode_utf16().count() > MAX_PATH || p.ends_with('/') {
        return None;
    }
    for seg in p.split('/') {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.starts_with('.')
            || seg.trim() != seg
            || is_junk_segment(seg)
        {
            return None;
        }
    }
    if !p.chars().all(is_safe_char) {
        return None;
    }
    if !parse_asset_path(&p).allowed {
        return None;
    }
    Some(p)
}

/// Exact parity with `SKIP` in `web/src/upload-files.ts`, `web/public/cli/hearthcade.mjs`, and `sync.mjs`.
/// `/(^|\/)(\.[^/]*|__MACOSX|Thumbs\.db|desktop\.ini|node_modules)(\/|$)|\.(pdb|dSYM)$/i`
pub fn is_skip_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".pdb") || lower.ends_with(".dsym") {
        return true;
    }
    path.split('/').any(|seg| {
        seg.starts_with('.')
            || seg.eq_ignore_ascii_case("__MACOSX")
            || seg.eq_ignore_ascii_case("Thumbs.db")
            || seg.eq_ignore_ascii_case("desktop.ini")
            || seg.eq_ignore_ascii_case("node_modules")
    })
}

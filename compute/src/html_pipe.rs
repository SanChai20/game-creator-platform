use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use memchr::{memchr, memmem};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use url::Url;

pub const MAX_FRAME_DEPTH: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScriptBody {
    pub start: usize,
    pub end: usize,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HtmlElement {
    pub tag: String,
    pub attrs: BTreeMap<String, String>,
    pub html: bool,
    pub line: usize,
    pub body: Option<ScriptBody>,
    pub open: Option<String>,
    #[serde(rename = "inTemplate")]
    pub in_template: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CleanMapResult {
    pub found: bool,
    pub text: Option<String>,
    pub left: Vec<String>,
}

/// Fast UTF-8 byte offset -> UTF-16 code-unit offset & 1-based line number mapper.
pub struct OffsetMapper<'a> {
    bytes: &'a [u8],
    is_ascii: bool,
    /// Byte offset of start of each 1-based line (`line_starts[0] == 0`).
    line_starts: Vec<usize>,
    /// Checkpoints every 256 bytes: `utf16_checkpoints[k]` = UTF-16 offset at byte `k * 256` (clamped to len).
    utf16_checkpoints: Vec<usize>,
}

impl<'a> OffsetMapper<'a> {
    pub fn new(text: &'a str) -> Self {
        let bytes = text.as_bytes();
        let is_ascii = text.is_ascii();
        let mut line_starts = Vec::with_capacity(64);
        line_starts.push(0);

        let mut i = 0usize;
        let n = bytes.len();
        while i < n {
            match bytes[i] {
                b'\r' => {
                    if i + 1 < n && bytes[i + 1] == b'\n' {
                        i += 2;
                    } else {
                        i += 1;
                    }
                    line_starts.push(i);
                }
                b'\n' => {
                    i += 1;
                    line_starts.push(i);
                }
                _ => {
                    i += 1;
                }
            }
        }

        let mut utf16_checkpoints = Vec::new();
        if !is_ascii {
            utf16_checkpoints.reserve(n / 256 + 2);
            let mut u16 = 0usize;
            let mut b = 0usize;
            for ch in text.chars() {
                if (b & 255) == 0 {
                    // Fill any skipped checkpoints if a multi-byte char crossed a 256 boundary
                    while utf16_checkpoints.len() <= (b >> 8) {
                        utf16_checkpoints.push(u16);
                    }
                }
                b += ch.len_utf8();
                u16 += ch.len_utf16();
            }
            while utf16_checkpoints.len() <= (n >> 8) {
                utf16_checkpoints.push(u16);
            }
        }

        Self {
            bytes,
            is_ascii,
            line_starts,
            utf16_checkpoints,
        }
    }

    #[inline]
    pub fn line_at_byte(&self, byte_off: usize) -> usize {
        self.line_starts.partition_point(|&s| s <= byte_off).max(1)
    }

    pub fn byte_to_utf16(&self, byte_off: usize) -> usize {
        let off = byte_off.min(self.bytes.len());
        if self.is_ascii {
            return off;
        }
        // Find nearest checkpoint <= off
        let mut idx = off >> 8;
        if idx >= self.utf16_checkpoints.len() {
            idx = self.utf16_checkpoints.len().saturating_sub(1);
        }
        let mut cur_b = idx << 8;
        // Adjust cur_b backwards to a UTF-8 char boundary if needed
        while cur_b > 0 && (self.bytes[cur_b] & 0xC0) == 0x80 {
            cur_b -= 1;
        }
        // Recompute u16 accurately from checkpoint aligned start if cur_b shifted
        let mut u16_off = if cur_b == (idx << 8) {
            self.utf16_checkpoints[idx]
        } else {
            let s = unsafe { std::str::from_utf8_unchecked(&self.bytes[..cur_b]) };
            s.encode_utf16().count()
        };
        let tail = unsafe { std::str::from_utf8_unchecked(&self.bytes[cur_b..off]) };
        for ch in tail.chars() {
            u16_off += ch.len_utf16();
        }
        u16_off
    }
}

#[derive(Debug, Clone)]
struct RawTag {
    is_end: bool,
    name: String,
    attrs: BTreeMap<String, String>,
    self_closing: bool,
    start_byte: usize,
    end_byte: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RawMode {
    None,
    Rcdata,
    Rawtext,
    ScriptData,
    Plaintext,
}

fn is_html_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0C)
}

fn decode_named_entity(name: &str, with_semi: bool) -> Option<&'static str> {
    // Common HTML5 entities (plus semicolon-optional legacy ones when !with_semi)
    match name {
        "amp" => Some("&"),
        "lt" => Some("<"),
        "gt" => Some(">"),
        "quot" => Some("\""),
        "apos" if with_semi => Some("'"),
        "nbsp" => Some("\u{00A0}"),
        "Tab" if with_semi => Some("\t"),
        "NewLine" if with_semi => Some("\n"),
        "copy" => Some("\u{00A9}"),
        "reg" => Some("\u{00AE}"),
        "trade" if with_semi => Some("\u{2122}"),
        "mdash" if with_semi => Some("\u{2014}"),
        "ndash" if with_semi => Some("\u{2013}"),
        "hellip" if with_semi => Some("\u{2026}"),
        "lsquo" if with_semi => Some("\u{2018}"),
        "rsquo" if with_semi => Some("\u{2019}"),
        "ldquo" if with_semi => Some("\u{201C}"),
        "rdquo" if with_semi => Some("\u{201D}"),
        "laquo" => Some("\u{00AB}"),
        "raquo" => Some("\u{00BB}"),
        "times" => Some("\u{00D7}"),
        "divide" => Some("\u{00F7}"),
        "plusmn" => Some("\u{00B1}"),
        "deg" => Some("\u{00B0}"),
        "para" => Some("\u{00B6}"),
        "sect" => Some("\u{00A7}"),
        "middot" => Some("\u{00B7}"),
        "bull" if with_semi => Some("\u{2022}"),
        "euro" if with_semi => Some("\u{20AC}"),
        "pound" => Some("\u{00A3}"),
        "yen" => Some("\u{00A5}"),
        "cent" => Some("\u{00A2}"),
        "excl" if with_semi => Some("!"),
        "num" if with_semi => Some("#"),
        "dollar" if with_semi => Some("$"),
        "percnt" if with_semi => Some("%"),
        "lpar" if with_semi => Some("("),
        "rpar" if with_semi => Some(")"),
        "ast" if with_semi => Some("*"),
        "plus" if with_semi => Some("+"),
        "comma" if with_semi => Some(","),
        "period" if with_semi => Some("."),
        "sol" if with_semi => Some("/"),
        "colon" if with_semi => Some(":"),
        "semi" if with_semi => Some(";"),
        "equals" if with_semi => Some("="),
        "quest" if with_semi => Some("?"),
        "commat" if with_semi => Some("@"),
        "lsqb" if with_semi => Some("["),
        "bsol" if with_semi => Some("\\"),
        "rsqb" if with_semi => Some("]"),
        "hat" if with_semi => Some("^"),
        "lowbar" if with_semi => Some("_"),
        "grave" if with_semi => Some("`"),
        "lcub" if with_semi => Some("{"),
        "verbar" if with_semi => Some("|"),
        "rcub" if with_semi => Some("}"),
        "tilde" if with_semi => Some("~"),
        _ => None,
    }
}

fn whatwg_codepoint(cp: u32) -> char {
    match cp {
        0 => '\u{FFFD}',
        0x80 => '\u{20AC}',
        0x82 => '\u{201A}',
        0x83 => '\u{0192}',
        0x84 => '\u{201E}',
        0x85 => '\u{2026}',
        0x86 => '\u{2020}',
        0x87 => '\u{2021}',
        0x88 => '\u{02C6}',
        0x89 => '\u{2030}',
        0x8A => '\u{0160}',
        0x8B => '\u{2039}',
        0x8C => '\u{0152}',
        0x8E => '\u{017D}',
        0x91 => '\u{2018}',
        0x92 => '\u{2019}',
        0x93 => '\u{201C}',
        0x94 => '\u{201D}',
        0x95 => '\u{2022}',
        0x96 => '\u{2013}',
        0x97 => '\u{2014}',
        0x98 => '\u{02DC}',
        0x99 => '\u{2122}',
        0x9A => '\u{0161}',
        0x9B => '\u{203A}',
        0x9C => '\u{0153}',
        0x9E => '\u{017E}',
        0x9F => '\u{0178}',
        0xD800..=0xDFFF => '\u{FFFD}',
        c if c > 0x10_FFFF => '\u{FFFD}',
        c => char::from_u32(c).unwrap_or('\u{FFFD}'),
    }
}

fn decode_attr_entities(raw: &[u8]) -> String {
    if memchr(b'&', raw).is_none() {
        return String::from_utf8_lossy(raw).into_owned();
    }
    let s = String::from_utf8_lossy(raw);
    let b = s.as_bytes();
    let n = b.len();
    let mut out = String::with_capacity(n);
    let mut i = 0usize;
    while i < n {
        if b[i] != b'&' {
            let start = i;
            i += 1;
            while i < n && b[i] != b'&' {
                i += 1;
            }
            out.push_str(&s[start..i]);
            continue;
        }
        if i + 1 >= n {
            out.push('&');
            break;
        }
        if b[i + 1] == b'#' {
            let mut j = i + 2;
            let is_hex = j < n && (b[j] == b'x' || b[j] == b'X');
            if is_hex {
                j += 1;
            }
            let dig_start = j;
            let mut val: u32 = 0;
            let mut overflow = false;
            while j < n {
                let d = match b[j] {
                    b'0'..=b'9' => (b[j] - b'0') as u32,
                    b'a'..=b'f' if is_hex => (b[j] - b'a' + 10) as u32,
                    b'A'..=b'F' if is_hex => (b[j] - b'A' + 10) as u32,
                    _ => break,
                };
                if !overflow {
                    val = val
                        .saturating_mul(if is_hex { 16 } else { 10 })
                        .saturating_add(d);
                    if val > 0x10_FFFF {
                        overflow = true;
                    }
                }
                j += 1;
            }
            if j > dig_start {
                if j < n && b[j] == b';' {
                    j += 1;
                }
                out.push(if overflow {
                    '\u{FFFD}'
                } else {
                    whatwg_codepoint(val)
                });
                i = j;
                continue;
            }
            out.push('&');
            i += 1;
            continue;
        }

        // Named reference
        let mut j = i + 1;
        while j < n && b[j].is_ascii_alphanumeric() && (j - (i + 1)) < 32 {
            j += 1;
        }
        if j > i + 1 {
            let name = &s[i + 1..j];
            let has_semi = j < n && b[j] == b';';
            let blocked_in_attr = !has_semi && j < n && (b[j].is_ascii_alphanumeric() || b[j] == b'=');
            if !blocked_in_attr {
                if let Some(repl) = decode_named_entity(name, has_semi) {
                    out.push_str(repl);
                    i = if has_semi { j + 1 } else { j };
                    continue;
                }
            }
        }
        out.push('&');
        i += 1;
    }
    out
}

fn parse_tag_at(bytes: &[u8], lt_pos: usize) -> Option<RawTag> {
    let n = bytes.len();
    let mut i = lt_pos + 1;
    if i >= n {
        return None;
    }
    let is_end = bytes[i] == b'/';
    if is_end {
        i += 1;
    }
    if i >= n || !bytes[i].is_ascii_alphabetic() {
        return None;
    }
    let name_start = i;
    i += 1;
    while i < n && !is_html_space(bytes[i]) && bytes[i] != b'/' && bytes[i] != b'>' {
        i += 1;
    }
    let name = std::str::from_utf8(&bytes[name_start..i])
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut attrs: BTreeMap<String, String> = BTreeMap::new();
    let mut self_closing = false;

    while i < n {
        while i < n && is_html_space(bytes[i]) {
            i += 1;
        }
        if i >= n {
            return None; // EOF inside tag
        }
        if bytes[i] == b'>' {
            return Some(RawTag {
                is_end,
                name,
                attrs,
                self_closing,
                start_byte: lt_pos,
                end_byte: i + 1,
            });
        }
        if bytes[i] == b'/' {
            i += 1;
            self_closing = i < n && bytes[i] == b'>';
            if self_closing {
                return Some(RawTag {
                    is_end,
                    name,
                    attrs,
                    self_closing: true,
                    start_byte: lt_pos,
                    end_byte: i + 1,
                });
            }
            continue;
        }
        // Attribute name
        let aname_start = i;
        while i < n
            && !is_html_space(bytes[i])
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let aname = std::str::from_utf8(&bytes[aname_start..i])
            .unwrap_or("")
            .to_ascii_lowercase();

        while i < n && is_html_space(bytes[i]) {
            i += 1;
        }
        let mut aval = String::new();
        if i < n && bytes[i] == b'=' {
            i += 1;
            while i < n && is_html_space(bytes[i]) {
                i += 1;
            }
            if i < n && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let vstart = i;
                if let Some(rel) = memchr(q, &bytes[i..]) {
                    let vend = i + rel;
                    aval = decode_attr_entities(&bytes[vstart..vend]);
                    i = vend + 1;
                } else {
                    return None; // EOF inside quoted attr
                }
            } else {
                let vstart = i;
                while i < n && !is_html_space(bytes[i]) && bytes[i] != b'>' {
                    i += 1;
                }
                aval = decode_attr_entities(&bytes[vstart..i]);
            }
        }
        if !aname.is_empty() && !is_end {
            attrs.entry(aname).or_insert(aval);
        }
    }
    None
}

fn find_rawtext_or_rcdata_end(bytes: &[u8], start: usize, tag: &str) -> Option<RawTag> {
    let n = bytes.len();
    let tag_bytes = tag.as_bytes();
    let mut i = start;
    while let Some(rel) = memchr(b'<', &bytes[i..]) {
        let pos = i + rel;
        if pos + 2 + tag_bytes.len() <= n
            && bytes[pos + 1] == b'/'
            && bytes[pos + 2..pos + 2 + tag_bytes.len()].eq_ignore_ascii_case(tag_bytes)
        {
            let after = bytes[pos + 2 + tag_bytes.len()];
            if is_html_space(after) || after == b'/' || after == b'>' {
                if let Some(end_tag) = parse_tag_at(bytes, pos) {
                    return Some(end_tag);
                }
                return None;
            }
        }
        i = pos + 1;
    }
    None
}

fn find_script_end(bytes: &[u8], start: usize) -> Option<RawTag> {
    // WHATWG Script data / Script data escaped / Script data double escaped state machine
    let n = bytes.len();
    let mut i = start;
    let mut escaped = false;
    let mut double_escaped = false;

    while i < n {
        if bytes[i] == b'<' {
            if !escaped && i + 3 < n && &bytes[i..i + 4] == b"<!--" {
                escaped = true;
                i += 4;
                continue;
            }
            if escaped
                && i + 7 < n
                && bytes[i + 1..i + 7].eq_ignore_ascii_case(b"script")
                && (is_html_space(bytes[i + 7]) || bytes[i + 7] == b'/' || bytes[i + 7] == b'>')
            {
                double_escaped = true;
                i += 7;
                continue;
            }
            if i + 8 < n
                && bytes[i + 1] == b'/'
                && bytes[i + 2..i + 8].eq_ignore_ascii_case(b"script")
                && (is_html_space(bytes[i + 8]) || bytes[i + 8] == b'/' || bytes[i + 8] == b'>')
            {
                if double_escaped {
                    double_escaped = false;
                    i += 8;
                    continue;
                }
                return parse_tag_at(bytes, i);
            }
            i += 1;
        } else if escaped && bytes[i] == b'-' && i + 2 < n && &bytes[i..i + 3] == b"-->" {
            escaped = false;
            double_escaped = false;
            i += 3;
        } else {
            i += 1;
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Namespace {
    Html,
    Svg,
    Math,
}

#[derive(Debug, Clone)]
struct OpenEl {
    tag: String,
    ns: Namespace,
    is_html_integration_point: bool,
    idx: usize,
}

fn is_void_html(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "basefont"
            | "bgsound"
            | "br"
            | "col"
            | "embed"
            | "frame"
            | "hr"
            | "img"
            | "input"
            | "keygen"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

fn is_head_tag(tag: &str) -> bool {
    matches!(
        tag,
        "base" | "basefont" | "bgsound" | "link" | "meta" | "noframes" | "script" | "style" | "template" | "title"
    )
}

fn is_foreign_breakout(tag: &str, attrs: &BTreeMap<String, String>) -> bool {
    if matches!(
        tag,
        "b" | "big"
            | "blockquote"
            | "body"
            | "br"
            | "center"
            | "code"
            | "dd"
            | "div"
            | "dl"
            | "dt"
            | "em"
            | "embed"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "head"
            | "hr"
            | "i"
            | "img"
            | "li"
            | "listing"
            | "menu"
            | "meta"
            | "nobr"
            | "ol"
            | "p"
            | "pre"
            | "ruby"
            | "s"
            | "small"
            | "span"
            | "strong"
            | "strike"
            | "sub"
            | "sup"
            | "table"
            | "tt"
            | "u"
            | "ul"
            | "var"
    ) {
        return true;
    }
    tag == "font"
        && (attrs.contains_key("color") || attrs.contains_key("face") || attrs.contains_key("size"))
}

fn adjust_svg_attr_name(attr: &str) -> String {
    match attr {
        "attributename" => "attributeName".to_string(),
        "attributetype" => "attributeType".to_string(),
        "basefrequency" => "baseFrequency".to_string(),
        "baseprofile" => "baseProfile".to_string(),
        "calcmode" => "calcMode".to_string(),
        "clippathunits" => "clipPathUnits".to_string(),
        "diffuseconstant" => "diffuseConstant".to_string(),
        "edgemode" => "edgeMode".to_string(),
        "filterunits" => "filterUnits".to_string(),
        "glyphref" => "glyphRef".to_string(),
        "gradienttransform" => "gradientTransform".to_string(),
        "gradientunits" => "gradientUnits".to_string(),
        "kernelmatrix" => "kernelMatrix".to_string(),
        "kernelunitlength" => "kernelUnitLength".to_string(),
        "keypoints" => "keyPoints".to_string(),
        "keysplines" => "keySplines".to_string(),
        "keytimes" => "keyTimes".to_string(),
        "lengthadjust" => "lengthAdjust".to_string(),
        "limitingconeangle" => "limitingConeAngle".to_string(),
        "markerheight" => "markerHeight".to_string(),
        "markerunits" => "markerUnits".to_string(),
        "markerwidth" => "markerWidth".to_string(),
        "maskcontentunits" => "maskContentUnits".to_string(),
        "maskunits" => "maskUnits".to_string(),
        "numoctaves" => "numOctaves".to_string(),
        "pathlength" => "pathLength".to_string(),
        "patterncontentunits" => "patternContentUnits".to_string(),
        "patterntransform" => "patternTransform".to_string(),
        "patternunits" => "patternUnits".to_string(),
        "pointsatx" => "pointsAtX".to_string(),
        "pointsaty" => "pointsAtY".to_string(),
        "pointsatz" => "pointsAtZ".to_string(),
        "preservealpha" => "preserveAlpha".to_string(),
        "preserveaspectratio" => "preserveAspectRatio".to_string(),
        "primitiveunits" => "primitiveUnits".to_string(),
        "refx" => "refX".to_string(),
        "refy" => "refY".to_string(),
        "repeatcount" => "repeatCount".to_string(),
        "repeatdur" => "repeatDur".to_string(),
        "requiredextensions" => "requiredExtensions".to_string(),
        "requiredfeatures" => "requiredFeatures".to_string(),
        "specularconstant" => "specularConstant".to_string(),
        "specularexponent" => "specularExponent".to_string(),
        "spreadmethod" => "spreadMethod".to_string(),
        "startoffset" => "startOffset".to_string(),
        "stddeviation" => "stdDeviation".to_string(),
        "stitchtiles" => "stitchTiles".to_string(),
        "surfacescale" => "surfaceScale".to_string(),
        "systemlanguage" => "systemLanguage".to_string(),
        "tablevalues" => "tableValues".to_string(),
        "targetx" => "targetX".to_string(),
        "targety" => "targetY".to_string(),
        "textlength" => "textLength".to_string(),
        "viewbox" => "viewBox".to_string(),
        "viewtarget" => "viewTarget".to_string(),
        "xchannelselector" => "xChannelSelector".to_string(),
        "ychannelselector" => "yChannelSelector".to_string(),
        "zoomandpan" => "zoomAndPan".to_string(),
        _ => attr.to_string(),
    }
}

fn adjust_svg_tag_name(tag: &str) -> String {
    match tag {
        "foreignobject" => "foreignObject".to_string(),
        "altglyph" => "altGlyph".to_string(),
        "altglyphdef" => "altGlyphDef".to_string(),
        "altglyphitem" => "altGlyphItem".to_string(),
        "animatecolor" => "animateColor".to_string(),
        "animatemotion" => "animateMotion".to_string(),
        "animatetransform" => "animateTransform".to_string(),
        "clippath" => "clipPath".to_string(),
        "feblend" => "feBlend".to_string(),
        "fecolormatrix" => "feColorMatrix".to_string(),
        "fecomponenttransfer" => "feComponentTransfer".to_string(),
        "fecomposite" => "feComposite".to_string(),
        "feconvolvematrix" => "feConvolveMatrix".to_string(),
        "fediffuselighting" => "feDiffuseLighting".to_string(),
        "fedisplacementmap" => "feDisplacementMap".to_string(),
        "fedistantlight" => "feDistantLight".to_string(),
        "fedropshadow" => "feDropShadow".to_string(),
        "feflood" => "feFlood".to_string(),
        "fefunca" => "feFuncA".to_string(),
        "fefuncb" => "feFuncB".to_string(),
        "fefuncg" => "feFuncG".to_string(),
        "fefuncr" => "feFuncR".to_string(),
        "fegaussianblur" => "feGaussianBlur".to_string(),
        "feimage" => "feImage".to_string(),
        "femerge" => "feMerge".to_string(),
        "femergenode" => "feMergeNode".to_string(),
        "femorphology" => "feMorphology".to_string(),
        "feoffset" => "feOffset".to_string(),
        "fepointlight" => "fePointLight".to_string(),
        "fespecularlighting" => "feSpecularLighting".to_string(),
        "fespotlight" => "feSpotLight".to_string(),
        "fetile" => "feTile".to_string(),
        "feturbulence" => "feTurbulence".to_string(),
        "glyphref" => "glyphRef".to_string(),
        "lineargradient" => "linearGradient".to_string(),
        "radialgradient" => "radialGradient".to_string(),
        "textpath" => "textPath".to_string(),
        _ => tag.to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TreeMode {
    Initial,
    BeforeHtml,
    BeforeHead,
    InHead,
    AfterHead,
    InBody,
}

pub fn scan_html(text: &str) -> Vec<HtmlElement> {
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mapper = OffsetMapper::new(text);

    // Internal node tree so implicit html/head/body and <template> order match parse5 pre-order traversal
    struct TreeNode {
        el: HtmlElement,
        children: Vec<usize>,
    }
    let mut nodes: Vec<TreeNode> = Vec::with_capacity(64);
    let mut root_children: Vec<usize> = Vec::new();

    let push_node = |nodes: &mut Vec<TreeNode>,
                     root_children: &mut Vec<usize>,
                     parent_idx: Option<usize>,
                     el: HtmlElement| -> usize {
        let idx = nodes.len();
        nodes.push(TreeNode {
            el,
            children: Vec::new(),
        });
        if let Some(p) = parent_idx {
            nodes[p].children.push(idx);
        } else {
            root_children.push(idx);
        }
        idx
    };

    let mut stack: Vec<OpenEl> = Vec::new();
    let mut template_depth: usize = 0;
    let mut mode = TreeMode::Initial;
    let mut html_idx: Option<usize> = None;
    let mut head_idx: Option<usize> = None;
    let mut body_idx: Option<usize> = None;

    let ensure_html = |nodes: &mut Vec<TreeNode>,
                       root_children: &mut Vec<usize>,
                       stack: &mut Vec<OpenEl>,
                       html_idx: &mut Option<usize>| {
        if html_idx.is_none() {
            let idx = push_node(
                nodes,
                root_children,
                None,
                HtmlElement {
                    tag: "html".to_string(),
                    attrs: BTreeMap::new(),
                    html: true,
                    line: 1,
                    body: None,
                    open: None,
                    in_template: false,
                },
            );
            *html_idx = Some(idx);
            stack.push(OpenEl {
                tag: "html".to_string(),
                ns: Namespace::Html,
                is_html_integration_point: false,
                idx,
            });
        }
    };

    let ensure_head = |nodes: &mut Vec<TreeNode>,
                       root_children: &mut Vec<usize>,
                       stack: &mut Vec<OpenEl>,
                       html_idx: &mut Option<usize>,
                       head_idx: &mut Option<usize>| {
        ensure_html(nodes, root_children, stack, html_idx);
        if head_idx.is_none() {
            let idx = push_node(
                nodes,
                root_children,
                *html_idx,
                HtmlElement {
                    tag: "head".to_string(),
                    attrs: BTreeMap::new(),
                    html: true,
                    line: 1,
                    body: None,
                    open: None,
                    in_template: false,
                },
            );
            *head_idx = Some(idx);
        }
    };

    let ensure_body = |nodes: &mut Vec<TreeNode>,
                       root_children: &mut Vec<usize>,
                       stack: &mut Vec<OpenEl>,
                       html_idx: &mut Option<usize>,
                       head_idx: &mut Option<usize>,
                       body_idx: &mut Option<usize>| {
        ensure_head(nodes, root_children, stack, html_idx, head_idx);
        if body_idx.is_none() {
            let idx = push_node(
                nodes,
                root_children,
                *html_idx,
                HtmlElement {
                    tag: "body".to_string(),
                    attrs: BTreeMap::new(),
                    html: true,
                    line: 1,
                    body: None,
                    open: None,
                    in_template: false,
                },
            );
            *body_idx = Some(idx);
            stack.push(OpenEl {
                tag: "body".to_string(),
                ns: Namespace::Html,
                is_html_integration_point: false,
                idx,
            });
        }
    };

    let mut pos = 0usize;
    let mut raw_mode = RawMode::None;
    let mut raw_tag_name = String::new();
    let mut raw_node_idx: Option<usize> = None;
    let mut raw_content_start: usize = 0;

    let comment_end_finder = memmem::Finder::new(b"-->");
    let cdata_end_finder = memmem::Finder::new(b"]]>");

    while pos < n {
        if raw_mode != RawMode::None {
            if raw_mode == RawMode::Plaintext {
                break;
            }
            let end_tag = if raw_mode == RawMode::ScriptData {
                find_script_end(bytes, pos)
            } else {
                find_rawtext_or_rcdata_end(bytes, pos, &raw_tag_name)
            };
            if let Some(et) = end_tag {
                if let Some(nidx) = raw_node_idx {
                    if raw_tag_name == "script" || raw_tag_name == "style" {
                        let start_u16 = mapper.byte_to_utf16(raw_content_start);
                        let end_u16 = mapper.byte_to_utf16(et.start_byte);
                        nodes[nidx].el.body = Some(ScriptBody {
                            start: start_u16,
                            end: end_u16,
                            text: text[raw_content_start..et.start_byte].to_string(),
                        });
                    }
                }
                // Pop the raw element off stack
                if let Some(pos_on_stack) = stack.iter().rposition(|o| o.idx == raw_node_idx.unwrap_or(usize::MAX)) {
                    stack.truncate(pos_on_stack);
                }
                pos = et.end_byte;
                raw_mode = RawMode::None;
                raw_node_idx = None;
            } else {
                if let Some(nidx) = raw_node_idx {
                    if raw_tag_name == "script" || raw_tag_name == "style" {
                        nodes[nidx].el.open = Some(text[raw_content_start..].to_string());
                    }
                }
                break;
            }
            continue;
        }

        // Data state: find next '<'
        let Some(rel) = memchr(b'<', &bytes[pos..]) else {
            // Non-whitespace text before body implies body
            if template_depth == 0
                && !matches!(mode, TreeMode::InBody)
                && bytes[pos..].iter().any(|&b| !is_html_space(b))
            {
                ensure_body(
                    &mut nodes,
                    &mut root_children,
                    &mut stack,
                    &mut html_idx,
                    &mut head_idx,
                    &mut body_idx,
                );
            }
            break;
        };
        let lt = pos + rel;
        if template_depth == 0
            && !matches!(mode, TreeMode::InBody)
            && bytes[pos..lt].iter().any(|&b| !is_html_space(b))
        {
            ensure_body(
                &mut nodes,
                &mut root_children,
                &mut stack,
                &mut html_idx,
                &mut head_idx,
                &mut body_idx,
            );
            mode = TreeMode::InBody;
        }

        if lt + 1 >= n {
            break;
        }

        // Comment <!-- ... -->
        if lt + 3 < n && &bytes[lt..lt + 4] == b"<!--" {
            if lt + 4 < n && bytes[lt + 4] == b'>' {
                pos = lt + 5;
                continue;
            }
            if lt + 5 < n && &bytes[lt + 4..lt + 6] == b"->" {
                pos = lt + 6;
                continue;
            }
            let search_from = lt + 4;
            if let Some(crel) = comment_end_finder.find(&bytes[search_from..]) {
                pos = search_from + crel + 3;
            } else {
                pos = n;
            }
            continue;
        }

        // CDATA in foreign content
        let in_foreign_now = stack
            .last()
            .is_some_and(|o| o.ns != Namespace::Html && !o.is_html_integration_point);
        if in_foreign_now && lt + 8 < n && &bytes[lt..lt + 9] == b"<![CDATA[" {
            let search_from = lt + 9;
            if let Some(crel) = cdata_end_finder.find(&bytes[search_from..]) {
                pos = search_from + crel + 3;
            } else {
                pos = n;
            }
            continue;
        }

        // Bogus comment <?... or <!... (including <!DOCTYPE ...>)
        if bytes[lt + 1] == b'!' || bytes[lt + 1] == b'?' {
            if matches!(mode, TreeMode::Initial)
                && lt + 9 <= n
                && bytes[lt + 2..lt + 9].eq_ignore_ascii_case(b"doctype")
            {
                mode = TreeMode::BeforeHtml;
            }
            if let Some(gt) = memchr(b'>', &bytes[lt + 2..]) {
                pos = lt + 2 + gt + 1;
            } else {
                pos = n;
            }
            continue;
        }

        // End tag or Start tag
        let Some(tag) = parse_tag_at(bytes, lt) else {
            pos = lt + 1;
            continue;
        };
        pos = tag.end_byte;

        if tag.is_end {
            // If closing foreign element or HTML integration point or template or script/style
            if let Some(match_pos) = stack.iter().rposition(|o| {
                o.tag.eq_ignore_ascii_case(&tag.name)
            }) {
                // If closing a foreign <script> or <style>, populate its body
                let target_idx = stack[match_pos].idx;
                if (nodes[target_idx].el.tag == "script" || nodes[target_idx].el.tag == "style")
                    && !nodes[target_idx].el.html
                    && nodes[target_idx].el.body.is_none()
                    && nodes[target_idx].el.open.is_some()
                {
                    // Find start_end saved temporarily in open_byte? Wait - handle via body_start map?
                    // Better: we know body_start from start tag end byte!
                }
                for popped in stack.drain(match_pos..) {
                    if popped.tag == "template" {
                        template_depth = template_depth.saturating_sub(1);
                    }
                    if popped.tag == "head" && matches!(mode, TreeMode::InHead) {
                        mode = TreeMode::AfterHead;
                    }
                }
            }
            continue;
        }

        // Start tag
        let tag_lower = tag.name.as_str();
        let in_foreign = stack
            .last()
            .is_some_and(|o| o.ns != Namespace::Html && !o.is_html_integration_point);

        if in_foreign && is_foreign_breakout(tag_lower, &tag.attrs) {
            while let Some(top) = stack.last() {
                if top.ns == Namespace::Html || top.is_html_integration_point {
                    break;
                }
                stack.pop();
            }
        }

        let cur_in_foreign = stack
            .last()
            .is_some_and(|o| o.ns != Namespace::Html && !o.is_html_integration_point);

        if !cur_in_foreign {
            // HTML namespace insertion rules for html/head/body
            if tag_lower == "html" && template_depth == 0 {
                if let Some(hidx) = html_idx {
                    for (k, v) in tag.attrs {
                        nodes[hidx].el.attrs.entry(k).or_insert(v);
                    }
                } else {
                    let idx = push_node(
                        &mut nodes,
                        &mut root_children,
                        None,
                        HtmlElement {
                            tag: "html".to_string(),
                            attrs: tag.attrs,
                            html: true,
                            line: mapper.line_at_byte(tag.start_byte),
                            body: None,
                            open: None,
                            in_template: false,
                        },
                    );
                    html_idx = Some(idx);
                    stack.push(OpenEl {
                        tag: "html".to_string(),
                        ns: Namespace::Html,
                        is_html_integration_point: false,
                        idx,
                    });
                    mode = TreeMode::BeforeHead;
                }
                continue;
            }
            if tag_lower == "head" && template_depth == 0 {
                if let Some(hidx) = head_idx {
                    for (k, v) in tag.attrs {
                        nodes[hidx].el.attrs.entry(k).or_insert(v);
                    }
                } else {
                    ensure_html(&mut nodes, &mut root_children, &mut stack, &mut html_idx);
                    let idx = push_node(
                        &mut nodes,
                        &mut root_children,
                        html_idx,
                        HtmlElement {
                            tag: "head".to_string(),
                            attrs: tag.attrs,
                            html: true,
                            line: mapper.line_at_byte(tag.start_byte),
                            body: None,
                            open: None,
                            in_template: false,
                        },
                    );
                    head_idx = Some(idx);
                    stack.push(OpenEl {
                        tag: "head".to_string(),
                        ns: Namespace::Html,
                        is_html_integration_point: false,
                        idx,
                    });
                    mode = TreeMode::InHead;
                }
                continue;
            }
            if tag_lower == "body" && template_depth == 0 {
                if let Some(bidx) = body_idx {
                    for (k, v) in tag.attrs {
                        nodes[bidx].el.attrs.entry(k).or_insert(v);
                    }
                } else {
                    // Pop head if still open
                    if let Some(hp) = stack.iter().rposition(|o| o.tag == "head") {
                        stack.truncate(hp);
                    }
                    ensure_head(
                        &mut nodes,
                        &mut root_children,
                        &mut stack,
                        &mut html_idx,
                        &mut head_idx,
                    );
                    let idx = push_node(
                        &mut nodes,
                        &mut root_children,
                        html_idx,
                        HtmlElement {
                            tag: "body".to_string(),
                            attrs: tag.attrs,
                            html: true,
                            line: mapper.line_at_byte(tag.start_byte),
                            body: None,
                            open: None,
                            in_template: false,
                        },
                    );
                    body_idx = Some(idx);
                    stack.push(OpenEl {
                        tag: "body".to_string(),
                        ns: Namespace::Html,
                        is_html_integration_point: false,
                        idx,
                    });
                    mode = TreeMode::InBody;
                }
                continue;
            }

            if template_depth == 0 && !matches!(mode, TreeMode::InBody) {
                if is_head_tag(tag_lower) && matches!(mode, TreeMode::Initial | TreeMode::BeforeHtml | TreeMode::BeforeHead | TreeMode::InHead) {
                    ensure_head(
                        &mut nodes,
                        &mut root_children,
                        &mut stack,
                        &mut html_idx,
                        &mut head_idx,
                    );
                    if !matches!(mode, TreeMode::InHead) {
                        mode = TreeMode::InHead;
                    }
                } else {
                    if let Some(hp) = stack.iter().rposition(|o| o.tag == "head") {
                        stack.truncate(hp);
                    }
                    ensure_body(
                        &mut nodes,
                        &mut root_children,
                        &mut stack,
                        &mut html_idx,
                        &mut head_idx,
                        &mut body_idx,
                    );
                    mode = TreeMode::InBody;
                }
            }
        }

        // Determine parent node
        let parent_idx = if cur_in_foreign {
            stack.last().map(|o| o.idx)
        } else if template_depth > 0 {
            stack.last().map(|o| o.idx)
        } else if matches!(mode, TreeMode::InHead) && is_head_tag(tag_lower) {
            if stack.last().is_some_and(|o| o.tag != "html" && o.tag != "head" && o.tag != "body") {
                stack.last().map(|o| o.idx)
            } else {
                head_idx
            }
        } else if stack.last().is_some_and(|o| o.tag != "html" && o.tag != "head") {
            stack.last().map(|o| o.idx)
        } else {
            body_idx.or(html_idx)
        };

        let (el_ns, el_name, is_html_ip) = if cur_in_foreign {
            let parent_ns = stack.last().map(|o| o.ns).unwrap_or(Namespace::Svg);
            let adj_name = if parent_ns == Namespace::Svg {
                adjust_svg_tag_name(tag_lower)
            } else {
                tag_lower.to_string()
            };
            let ip = if parent_ns == Namespace::Svg {
                matches!(tag_lower, "foreignobject" | "desc" | "title")
            } else {
                matches!(tag_lower, "mi" | "mo" | "mn" | "ms" | "mtext")
                    || (tag_lower == "annotation-xml"
                        && tag.attrs.get("encoding").is_some_and(|e| {
                            e.eq_ignore_ascii_case("text/html")
                                || e.eq_ignore_ascii_case("application/xhtml+xml")
                        }))
            };
            (parent_ns, adj_name, ip)
        } else if tag_lower == "svg" {
            (Namespace::Svg, "svg".to_string(), false)
        } else if tag_lower == "math" {
            (Namespace::Math, "math".to_string(), false)
        } else {
            (Namespace::Html, tag_lower.to_string(), false)
        };

        let in_tpl = template_depth > 0;
        let line = mapper.line_at_byte(tag.start_byte);

        let is_foreign_script_or_style =
            el_ns != Namespace::Html && (tag_lower == "script" || tag_lower == "style");

        let adjusted_attrs = if el_ns == Namespace::Svg {
            let mut m = BTreeMap::new();
            for (k, v) in tag.attrs {
                m.entry(adjust_svg_attr_name(&k)).or_insert(v);
            }
            m
        } else {
            tag.attrs
        };

        let idx = push_node(
            &mut nodes,
            &mut root_children,
            parent_idx,
            HtmlElement {
                tag: el_name.clone(),
                attrs: adjusted_attrs,
                html: el_ns == Namespace::Html,
                line,
                body: None,
                open: if is_foreign_script_or_style {
                    Some(text[tag.end_byte..].to_string())
                } else {
                    None
                },
                in_template: in_tpl,
            },
        );

        if el_ns != Namespace::Html {
            if !tag.self_closing {
                // If foreign <script> or <style>, parse until matching </script> or </style> in foreign content?
                // Wait: in parse5, foreign <script>/<style> parses text children until </script>/<style>
                // and records startTag/endTag!
                if is_foreign_script_or_style {
                    if let Some(et) = find_rawtext_or_rcdata_end(bytes, tag.end_byte, tag_lower) {
                        nodes[idx].el.open = None;
                        nodes[idx].el.body = Some(ScriptBody {
                            start: mapper.byte_to_utf16(tag.end_byte),
                            end: mapper.byte_to_utf16(et.start_byte),
                            text: text[tag.end_byte..et.start_byte].to_string(),
                        });
                        pos = et.end_byte;
                        continue;
                    }
                    // Unclosed foreign script/style: open already holds text[tag.end_byte..]
                    break;
                }
                stack.push(OpenEl {
                    tag: tag_lower.to_string(),
                    ns: el_ns,
                    is_html_integration_point: is_html_ip,
                    idx,
                });
            }
            continue;
        }

        if tag_lower == "template" {
            template_depth += 1;
            stack.push(OpenEl {
                tag: "template".to_string(),
                ns: Namespace::Html,
                is_html_integration_point: false,
                idx,
            });
            continue;
        }

        if is_void_html(tag_lower) {
            continue;
        }

        // Rawtext / RCDATA / Script transitions in HTML namespace
        let next_raw = match tag_lower {
            "script" => RawMode::ScriptData,
            "style" | "xmp" | "iframe" | "noembed" | "noframes" | "noscript" => RawMode::Rawtext,
            "textarea" | "title" => RawMode::Rcdata,
            "plaintext" => RawMode::Plaintext,
            _ => RawMode::None,
        };

        stack.push(OpenEl {
            tag: tag_lower.to_string(),
            ns: Namespace::Html,
            is_html_integration_point: false,
            idx,
        });

        if next_raw != RawMode::None {
            raw_mode = next_raw;
            raw_tag_name = tag_lower.to_string();
            raw_node_idx = Some(idx);
            raw_content_start = tag.end_byte;
        }
    }

    // Ensure html/head/body exist for empty or partial fragments matching parse5
    if body_idx.is_none() {
        ensure_body(
            &mut nodes,
            &mut root_children,
            &mut stack,
            &mut html_idx,
            &mut head_idx,
            &mut body_idx,
        );
    }

    // Flatten in pre-order traversal matching html-scan.js
    let mut out = Vec::with_capacity(nodes.len());
    fn visit(idx: usize, nodes: &[TreeNode], out: &mut Vec<HtmlElement>) {
        out.push(nodes[idx].el.clone());
        for &c in &nodes[idx].children {
            visit(c, nodes, out);
        }
    }
    for r in root_children {
        visit(r, &nodes, &mut out);
    }
    out
}

pub fn script_kind(attrs: &BTreeMap<String, String>) -> &'static str {
    let Some(t) = attrs.get("type") else {
        return "classic";
    };
    let lower = t.trim().to_ascii_lowercase();
    match lower.as_str() {
        "module" => "module",
        "importmap" => "importmap",
        ""
        | "text/javascript"
        | "application/javascript"
        | "application/ecmascript"
        | "application/x-ecmascript"
        | "application/x-javascript"
        | "text/ecmascript"
        | "text/javascript1.0"
        | "text/javascript1.1"
        | "text/javascript1.2"
        | "text/javascript1.3"
        | "text/javascript1.4"
        | "text/javascript1.5"
        | "text/jscript"
        | "text/livescript"
        | "text/x-ecmascript"
        | "text/x-javascript" => "classic",
        _ => "data",
    }
}

pub fn base_href(els: &[HtmlElement]) -> Option<&str> {
    els.iter()
        .find(|e| e.html && !e.in_template && e.tag == "base" && e.attrs.contains_key("href"))
        .and_then(|e| e.attrs.get("href").map(|s| s.trim()))
}

const ORIGIN: &str = "https://game.invalid";

pub fn doc_base(page_path: &str, els: &[HtmlElement]) -> Option<String> {
    let clean_page = page_path.trim_start_matches('/');
    let mut base = Url::parse(&format!("{ORIGIN}/{clean_page}")).ok()?;
    if let Some(b) = base_href(els) {
        if let Ok(next) = base.join(b) {
            base = next;
        }
    }
    if base.origin().ascii_serialization() == ORIGIN {
        Some(base.path().trim_start_matches('/').to_string())
    } else {
        None
    }
}

pub fn resolve_ref(page_path: &str, els: &[HtmlElement], r: &str) -> Option<String> {
    let clean_page = page_path.trim_start_matches('/');
    let mut base = Url::parse(&format!("{ORIGIN}/{clean_page}")).ok()?;
    if let Some(b) = base_href(els) {
        if let Ok(next) = base.join(b) {
            base = next;
        }
    }
    let u = base.join(r.trim()).ok()?;
    if u.origin().ascii_serialization() != ORIGIN {
        return None;
    }
    let p = u.path().trim_start_matches('/');
    let decoded = percent_decode_utf8(p);
    Some(decoded)
}

fn percent_decode_utf8(s: &str) -> String {
    let bytes = s.as_bytes();
    if memchr(b'%', bytes).is_none() {
        return s.to_string();
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn data_url_text(r: &str) -> Option<String> {
    let trimmed = r.trim_start();
    if trimmed.len() < 5 || !trimmed[..5].eq_ignore_ascii_case("data:") {
        return None;
    }
    let rest = &trimmed[5..];
    let comma = rest.find(',')?;
    let meta = &rest[..comma];
    let body = &rest[comma + 1..];

    let meta_trimmed = meta.trim_end();
    let is_b64 = meta_trimmed.len() >= 7
        && meta_trimmed[meta_trimmed.len() - 7..].eq_ignore_ascii_case(";base64");
    if is_b64 {
        let compact: String = body.chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = STANDARD.decode(compact.as_bytes()).ok()?;
        Some(String::from_utf8_lossy(&bytes).into_owned())
    } else {
        Some(percent_decode_utf8(body))
    }
}

pub fn csp_pins_inline(els: &[HtmlElement]) -> bool {
    els.iter().any(|e| {
        if !e.html || e.tag != "meta" {
            return false;
        }
        let eq = e
            .attrs
            .get("http-equiv")
            .map(|s| s.trim().eq_ignore_ascii_case("content-security-policy"))
            .unwrap_or(false);
        if !eq {
            return false;
        }
        let content = e.attrs.get("content").map(String::as_str).unwrap_or("");
        contains_sha_quote(content)
    })
}

fn contains_sha_quote(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0usize;
    while i + 8 <= b.len() {
        if b[i] == b'\''
            && b[i + 1..i + 4].eq_ignore_ascii_case(b"sha")
            && (b[i + 4..i + 8].eq_ignore_ascii_case(b"256-")
                || b[i + 4..i + 8].eq_ignore_ascii_case(b"384-")
                || b[i + 4..i + 8].eq_ignore_ascii_case(b"512-"))
        {
            return true;
        }
        i += 1;
    }
    false
}

pub fn is_inline_code_el(e: &HtmlElement) -> bool {
    (e.tag == "script"
        && !e.attrs.contains_key("src")
        && matches!(script_kind(&e.attrs), "classic" | "module"))
        || e.tag == "style"
}

pub fn integrity_refs(els: &[HtmlElement]) -> Vec<String> {
    let mut out = Vec::new();
    for e in els {
        if !e.html {
            continue;
        }
        let pinned = e
            .attrs
            .get("integrity")
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if e.tag == "script" && pinned {
            if let Some(src) = e.attrs.get("src") {
                out.push(src.clone());
            }
        }
        if e.tag == "link" && pinned {
            if let Some(href) = e.attrs.get("href") {
                out.push(href.clone());
            }
        }
        if e.tag == "script" && script_kind(&e.attrs) == "importmap" {
            if let Some(body) = &e.body {
                if let Ok(serde_json::Value::Object(map)) =
                    serde_json::from_str::<serde_json::Value>(&body.text)
                {
                    if let Some(serde_json::Value::Object(integ)) = map.get("integrity") {
                        for k in integ.keys() {
                            out.push(k.clone());
                        }
                    }
                }
            }
        }
    }
    out
}

pub struct PinnedScriptsResult {
    pub pinned: HashSet<String>,
    pub too_deep: bool,
}

pub fn pinned_scripts(pages: &[(&str, &str, Option<&[HtmlElement]>)]) -> PinnedScriptsResult {
    let mut out = HashSet::new();
    let mut too_deep = false;

    fn walk(
        base: &str,
        els: &[HtmlElement],
        depth: usize,
        out: &mut HashSet<String>,
        too_deep: &mut bool,
    ) {
        for r in integrity_refs(els) {
            if let Some(p) = resolve_ref(base, els, &r) {
                out.insert(format!("{p}.gz"));
                out.insert(format!("{p}.br"));
                out.insert(p);
            }
        }
        if depth >= MAX_FRAME_DEPTH {
            if els
                .iter()
                .any(|e| e.tag == "iframe" && e.attrs.contains_key("srcdoc"))
            {
                *too_deep = true;
            }
            return;
        }
        let Some(inner) = doc_base(base, els) else {
            return;
        };
        for e in els {
            if e.tag == "iframe" {
                if let Some(srcdoc) = e.attrs.get("srcdoc") {
                    let sub_els = scan_html(srcdoc);
                    walk(&inner, &sub_els, depth + 1, out, too_deep);
                }
            }
        }
    }

    for &(path, text, pre_els) in pages {
        if let Some(els) = pre_els {
            walk(path, els, 0, &mut out, &mut too_deep);
        } else {
            let els = scan_html(text);
            walk(path, &els, 0, &mut out, &mut too_deep);
        }
    }

    PinnedScriptsResult {
        pinned: out,
        too_deep,
    }
}

pub fn code_run_html(els: &[HtmlElement], depth: usize, too_deep: &mut bool) -> Vec<String> {
    let mut out = Vec::new();
    for e in els {
        if e.tag == "script" {
            if let Some(src) = e.attrs.get("src") {
                if let Some(d) = data_url_text(src) {
                    out.push(d);
                }
                continue;
            }
            let k = script_kind(&e.attrs);
            if k == "classic" || k == "module" {
                if let Some(b) = &e.body {
                    out.push(b.text.clone());
                } else {
                    out.push(e.open.clone().unwrap_or_default());
                }
            }
        } else if e.tag == "iframe" {
            let sub = e
                .attrs
                .get("srcdoc")
                .cloned()
                .or_else(|| e.attrs.get("src").and_then(|s| data_url_text(s)));
            if let Some(sub_html) = sub {
                if depth >= MAX_FRAME_DEPTH {
                    *too_deep = true;
                } else {
                    let sub_els = scan_html(&sub_html);
                    out.extend(code_run_html(&sub_els, depth + 1, too_deep));
                }
            }
        }
    }
    out
}

/// Fast pre-check matching `LOOSE_MAP = /[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*data:/`
pub fn may_have_inline_map(text: &str) -> bool {
    let b = text.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        let Some(rel) = memchr::memchr2(b'#', b'@', &b[i..]) else {
            return false;
        };
        let mut p = i + rel + 1;
        while p < b.len() && (b[p] == b' ' || b[p] == b'\t') {
            p += 1;
        }
        if b[p..].starts_with(b"sourceMappingURL") {
            p += b"sourceMappingURL".len();
            while p < b.len() && (b[p] == b' ' || b[p] == b'\t') {
                p += 1;
            }
            if p < b.len() && b[p] == b'=' {
                p += 1;
                while p < b.len() && (b[p] == b' ' || b[p] == b'\t') {
                    p += 1;
                }
                if b[p..].starts_with(b"data:") {
                    return true;
                }
            }
        }
        i = i + rel + 1;
    }
    false
}

/// Matches `MAP_COMMENT = /^\s*[#@]\s*sourceMappingURL\s*=\s*data:/` on comment inner value.
pub fn is_map_comment_value(val: &str) -> bool {
    let trimmed = val.trim_start();
    let Some(first) = trimmed.as_bytes().first() else {
        return false;
    };
    if *first != b'#' && *first != b'@' {
        return false;
    }
    let after_sigil = trimmed[1..].trim_start();
    let Some(after_key) = after_sigil.strip_prefix("sourceMappingURL") else {
        return false;
    };
    let after_eq = after_key.trim_start();
    let Some(after_eq) = after_eq.strip_prefix('=') else {
        return false;
    };
    after_eq.trim_start().starts_with("data:")
}

#[derive(Debug, Clone, Copy)]
struct CssCommentSpan {
    start: usize,
    end: usize,
}

fn css_comments(text: &str) -> Option<Vec<CssCommentSpan>> {
    let b = text.as_bytes();
    let n = b.len();
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < n {
        let c = b[i];
        if c == b'"' || c == b'\'' {
            i += 1;
            while i < n && b[i] != c && b[i] != b'\n' {
                if b[i] == b'\\' {
                    i += 1;
                    if i < n {
                        // Advance past one full UTF-8 char
                        let ch_len = utf8_char_len(b[i]);
                        i += ch_len;
                    }
                } else {
                    i += 1;
                }
            }
            if i < n {
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < n && b[i + 1] == b'*' {
            let rel = memmem::find(&b[i + 2..], b"*/")?;
            let end = i + 2 + rel + 2;
            out.push(CssCommentSpan { start: i, end });
            i = end;
            continue;
        }
        if (c == b'u' || c == b'U')
            && (i == 0 || !is_word_or_hyphen_before(text, i))
            && starts_with_unquoted_url(&text[i..])
        {
            let close_rel = memchr(b')', &b[i..])?;
            i = i + close_rel + 1;
            continue;
        }
        i += 1;
    }
    Some(out)
}

fn utf8_char_len(first_byte: u8) -> usize {
    if first_byte < 0x80 {
        1
    } else if (first_byte & 0xE0) == 0xC0 {
        2
    } else if (first_byte & 0xF0) == 0xE0 {
        3
    } else {
        4
    }
}

fn is_word_or_hyphen_before(text: &str, byte_idx: usize) -> bool {
    let Some(prev) = text[..byte_idx].chars().next_back() else {
        return false;
    };
    prev.is_ascii_alphanumeric() || prev == '_' || prev == '-'
}

fn starts_with_unquoted_url(slice: &str) -> bool {
    let prefix: String = slice.chars().take(64).collect();
    let b = prefix.as_bytes();
    if b.len() < 5 || !b[..4].eq_ignore_ascii_case(b"url(") {
        return false;
    }
    let after = prefix[4..].trim_start();
    let Some(first) = after.chars().next() else {
        return false;
    };
    !matches!(first, '\'' | '"' | ')')
}

fn css_separated_before(text: &str, start: usize) -> bool {
    let Some(ch) = text[..start].chars().next_back() else {
        return true;
    };
    ch.is_whitespace() || matches!(ch, '{' | '}' | ';')
}

fn css_separated_after(text: &str, end: usize) -> bool {
    let Some(ch) = text[end..].chars().next() else {
        return true;
    };
    ch.is_whitespace() || matches!(ch, '{' | '}' | ';')
}

pub fn clean_css_inline_maps(text: &str) -> CleanMapResult {
    if !may_have_inline_map(text) {
        return CleanMapResult {
            found: false,
            text: Some(text.to_string()),
            left: Vec::new(),
        };
    }
    let Some(comments) = css_comments(text) else {
        return CleanMapResult {
            found: true,
            text: None,
            left: Vec::new(),
        };
    };
    let maps: Vec<CssCommentSpan> = comments
        .into_iter()
        .filter(|c| is_map_comment_value(&text[c.start + 2..c.end - 2]))
        .collect();
    if maps.is_empty() {
        return CleanMapResult {
            found: false,
            text: Some(text.to_string()),
            left: Vec::new(),
        };
    }

    let mut out = String::with_capacity(text.len());
    let mut at = 0usize;
    for c in &maps {
        if !css_separated_before(text, c.start) && !css_separated_after(text, c.end) {
            return CleanMapResult {
                found: true,
                text: None,
                left: Vec::new(),
            };
        }
        out.push_str(&text[at..c.start]);
        at = c.end;
    }
    out.push_str(&text[at..]);

    let Some(after) = css_comments(&out) else {
        return CleanMapResult {
            found: true,
            text: None,
            left: Vec::new(),
        };
    };
    if after
        .into_iter()
        .any(|c| is_map_comment_value(&out[c.start + 2..c.end - 2]))
    {
        return CleanMapResult {
            found: true,
            text: None,
            left: Vec::new(),
        };
    }
    CleanMapResult {
        found: true,
        text: Some(out),
        left: Vec::new(),
    }
}

pub fn clean_html<F>(page: &str, clean_js: &F) -> CleanMapResult
where
    F: Fn(&str) -> CleanMapResult,
{
    let els = scan_html(page);
    let mut left: Vec<String> = Vec::new();
    let mut found = false;

    struct Edit {
        start_u16: usize,
        end_u16: usize,
        text: String,
    }
    let mut edits: Vec<Edit> = Vec::new();

    for e in &els {
        // Attributes carrying code: data: script, data: stylesheet, iframe srcdoc, iframe data:
        let mut in_attr: Vec<(&str, String, &str)> = Vec::new();
        if e.tag == "script" {
            if let Some(src) = e.attrs.get("src").and_then(|s| data_url_text(s)) {
                in_attr.push(("a data: script", src, "js"));
            }
        }
        if e.tag == "link" {
            if let Some(href) = e.attrs.get("href").and_then(|s| data_url_text(s)) {
                in_attr.push(("a data: stylesheet", href, "css"));
            }
        }
        if e.tag == "iframe" {
            if let Some(srcdoc) = e.attrs.get("srcdoc") {
                in_attr.push(("an iframe srcdoc page", srcdoc.clone(), "html"));
            }
            if let Some(src) = e.attrs.get("src").and_then(|s| data_url_text(s)) {
                in_attr.push(("a data: iframe page", src, "html"));
            }
        }
        for (what, body, kind) in in_attr {
            if kind != "html" && !may_have_inline_map(&body) {
                continue;
            }
            let r = match kind {
                "html" => clean_html(&body, clean_js),
                "css" => clean_css_inline_maps(&body),
                _ => clean_js(&body),
            };
            if r.found {
                found = true;
                left.push(format!(
                    "{what} (line {}) carries one: put that code in a file of its own",
                    e.line
                ));
            }
        }

        if e.tag != "script" && e.tag != "style" {
            continue;
        }
        let Some(text) = e
            .body
            .as_ref()
            .map(|b| b.text.as_str())
            .or(e.open.as_deref())
        else {
            continue;
        };
        if !may_have_inline_map(text) {
            continue;
        }
        if !is_inline_code_el(e) {
            if !e.html && (e.tag == "style" || script_kind(&e.attrs) != "data") {
                found = true;
                left.push(format!("an SVG <{}> (line {}) carries one", e.tag, e.line));
            }
            continue;
        }

        let r = if e.tag == "style" {
            clean_css_inline_maps(text)
        } else {
            clean_js(text)
        };
        if !r.found {
            continue;
        }
        found = true;
        let (Some(cleaned_text), Some(body)) = (r.text, e.body.as_ref()) else {
            left.push(format!(
                "the <{}> at line {} carries one that cannot be taken out safely",
                e.tag, e.line
            ));
            continue;
        };
        if !e.html {
            left.push(format!(
                "the <{}> at line {} carries one that cannot be taken out safely",
                e.tag, e.line
            ));
            continue;
        }
        edits.push(Edit {
            start_u16: body.start,
            end_u16: body.end,
            text: cleaned_text,
        });
    }

    if !found {
        return CleanMapResult {
            found: false,
            text: Some(page.to_string()),
            left,
        };
    }

    if !edits.is_empty() && csp_pins_inline(&els) {
        let mut out_left = vec!["a Content-Security-Policy hash pins the page's inline code".to_string()];
        out_left.extend(left);
        return CleanMapResult {
            found: true,
            text: None,
            left: out_left,
        };
    }

    // Apply UTF-16 edits cleanly using UTF-16 slice assembly (since page may contain non-ASCII)
    let mut u16: Vec<u16> = page.encode_utf16().collect();
    edits.sort_by(|a, b| b.start_u16.cmp(&a.start_u16));
    for edit in edits {
        let rep: Vec<u16> = edit.text.encode_utf16().collect();
        u16.splice(edit.start_u16..edit.end_u16, rep);
    }
    let out = String::from_utf16_lossy(&u16);

    let again = scan_html(&out);
    let structural_same = again.len() == els.len()
        && again
            .iter()
            .zip(els.iter())
            .all(|(a, b)| a.tag == b.tag && a.attrs == b.attrs);
    if !structural_same {
        let mut out_left = vec!["the page would not read the same after cleaning".to_string()];
        out_left.extend(left);
        return CleanMapResult {
            found: true,
            text: None,
            left: out_left,
        };
    }

    CleanMapResult {
        found: true,
        text: Some(out),
        left,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_scripts_templates_svg_textarea_and_utf16_offsets() {
        let html = "<!doctype html><template><base href=\"help/\"></template><base href=\"assets/\"><textarea><script>bad()</script></textarea><svg><script /></svg><p title=\"1 > 0\">😀</p><script type=\"module\">boot();\n</script>";
        let els = scan_html(html);
        assert_eq!(base_href(&els), Some("assets/"));
        let mod_script = els.iter().find(|e| e.tag == "script" && e.html).unwrap();
        assert_eq!(mod_script.body.as_ref().unwrap().text, "boot();\n");
        let u16_slice: String = {
            let u: Vec<u16> = html.encode_utf16().collect();
            let b = mod_script.body.as_ref().unwrap();
            String::from_utf16_lossy(&u[b.start..b.end])
        };
        assert_eq!(u16_slice, "boot();\n");
    }

    #[test]
    fn cleans_css_inline_maps_preserving_urls_and_separated_rules() {
        let css = "a{background:url(ui/*frame.png)}\n/*# sourceMappingURL=data:e30= */\n.c{content:\"/*# sourceMappingURL=data:x */\"}";
        let res = clean_css_inline_maps(css);
        assert!(res.found);
        assert_eq!(
            res.text.as_deref(),
            Some("a{background:url(ui/*frame.png)}\n\n.c{content:\"/*# sourceMappingURL=data:x */\"}")
        );

        let unsafe_css = "div/*# sourceMappingURL=data:x */span{}";
        let res2 = clean_css_inline_maps(unsafe_css);
        assert!(res2.found);
        assert_eq!(res2.text, None);
    }
}

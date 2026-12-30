use std::collections::{BTreeSet, HashMap};

use serde::{Deserialize, Serialize};

use crate::normalize::{country_code, normalize, remark_countries, tokens};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryType {
    Individual,
    Entity,
    Any,
}

impl EntryType {
    #[inline]
    pub fn as_u8(self) -> u8 {
        match self {
            EntryType::Individual => 0,
            EntryType::Entity => 1,
            EntryType::Any => 2,
        }
    }

    #[inline]
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => EntryType::Individual,
            1 => EntryType::Entity,
            _ => EntryType::Any,
        }
    }

    #[inline]
    pub fn as_str(self) -> &'static str {
        match self {
            EntryType::Individual => "individual",
            EntryType::Entity => "entity",
            EntryType::Any => "any",
        }
    }

    #[inline]
    pub fn matches(self, query: EntryType) -> bool {
        self == query || self == EntryType::Any
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ListCode {
    SDN,
    CONS,
    EL,
    DPL,
}

impl ListCode {
    #[inline]
    pub fn as_u8(self) -> u8 {
        match self {
            ListCode::SDN => 0,
            ListCode::CONS => 1,
            ListCode::EL => 2,
            ListCode::DPL => 3,
        }
    }

    #[inline]
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => ListCode::SDN,
            1 => ListCode::CONS,
            2 => ListCode::EL,
            _ => ListCode::DPL,
        }
    }

    #[inline]
    pub fn as_str(self) -> &'static str {
        match self {
            ListCode::SDN => "SDN",
            ListCode::CONS => "CONS",
            ListCode::EL => "EL",
            ListCode::DPL => "DPL",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListedName {
    pub uid: String,
    pub list: ListCode,
    pub etype: EntryType,
    pub name: String,
    pub norm: String,
    pub countries: String,
    pub programs: String,
    pub primary: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CslEntry {
    pub id: String,
    pub list: ListCode,
    pub etype: EntryType,
    pub name: String,
    pub alt: Vec<String>,
    pub countries: Vec<String>,
    pub programs: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CslNamesResult {
    pub sdn: usize,
    pub cons: usize,
    pub el: usize,
    pub dpl: usize,
    pub names: Vec<ListedName>,
}

/// Truncate by UTF-16 code units (or chars) to match JS `.slice(0, max)`.
fn truncate_utf16(s: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut end = s.len();
    for (idx, ch) in s.char_indices() {
        let u = ch.len_utf16();
        if units + u > max_units {
            end = idx;
            break;
        }
        units += u;
    }
    s[..end].to_string()
}

/// Incremental RFC 4180 CSV reader matching `CsvReader` in `sanctions-core.ts`.
#[derive(Default)]
pub struct CsvReader {
    row: Vec<String>,
    f: String,
    q: bool,
    quote_end: bool,
    cr: bool,
}

impl CsvReader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, text: &str) -> Vec<Vec<String>> {
        let mut out = Vec::new();
        for ch in text.chars() {
            if self.cr {
                self.cr = false;
                if ch == '\n' {
                    continue;
                }
            }
            if self.q {
                if self.quote_end {
                    self.quote_end = false;
                    if ch == '"' {
                        self.f.push('"');
                        continue;
                    }
                    self.q = false;
                } else if ch == '"' {
                    self.quote_end = true;
                    continue;
                } else {
                    self.f.push(ch);
                    continue;
                }
            }
            if ch == '"' {
                self.q = true;
                self.quote_end = false;
            } else if ch == ',' {
                self.row.push(std::mem::take(&mut self.f));
            } else if ch == '\n' || ch == '\r' {
                self.cr = ch == '\r';
                self.end(&mut out);
            } else if ch != '\u{001a}' {
                self.f.push(ch);
            }
        }
        out
    }

    pub fn finish(&mut self) -> Vec<Vec<String>> {
        let mut out = Vec::new();
        if self.q && self.quote_end {
            self.q = false;
            self.quote_end = false;
        }
        self.end(&mut out);
        out
    }

    fn end(&mut self, out: &mut Vec<Vec<String>>) {
        self.row.push(std::mem::take(&mut self.f));
        if self.row.iter().any(|x| !x.trim().is_empty()) {
            out.push(std::mem::take(&mut self.row));
        } else {
            self.row.clear();
        }
    }
}

pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let mut r = CsvReader::new();
    let mut rows = r.push(text);
    rows.extend(r.finish());
    for row in &mut rows {
        for cell in row.iter_mut() {
            let t = cell.trim();
            if t == "-0-" {
                cell.clear();
            } else if t.len() != cell.len() {
                *cell = t.to_string();
            }
        }
    }
    rows
}

fn clean_ofac_programs(raw: &str) -> String {
    // (r[3] || '').replace(/\]\s*\[/g, ', ').replace(/[[\]]/g, '').slice(0, 200)
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == ']' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && chars[j] == '[' {
                out.push_str(", ");
                i = j + 1;
                continue;
            }
            i += 1;
            continue;
        }
        if chars[i] == '[' {
            i += 1;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    truncate_utf16(&out, 200)
}

pub fn parse_list(
    list: ListCode,
    prim_csv: &str,
    alt_csv: &str,
    add_csv: &str,
) -> (usize, Vec<ListedName>) {
    let mut countries: HashMap<String, BTreeSet<String>> = HashMap::new();
    let add_country = |map: &mut HashMap<String, BTreeSet<String>>, id: &str, c: Option<&str>| {
        if let Some(code) = c {
            map.entry(id.to_string())
                .or_default()
                .insert(code.to_string());
        }
    };

    for r in parse_csv(add_csv) {
        if let Some(id) = r.first().filter(|s| !s.is_empty()) {
            let raw_c = r.get(4).map(|s| s.as_str()).unwrap_or("");
            add_country(&mut countries, id, country_code(raw_c));
        }
    }

    struct PrimEntry {
        id: String,
        name: String,
        etype: EntryType,
        programs: String,
    }
    let mut prim_vec: Vec<PrimEntry> = Vec::new();
    let mut prim_idx: HashMap<String, usize> = HashMap::new();

    for r in parse_csv(prim_csv) {
        let id = r.first().map(|s| s.as_str()).unwrap_or("");
        let name = r.get(1).map(|s| s.as_str()).unwrap_or("");
        let rtype = r.get(2).map(|s| s.to_ascii_lowercase()).unwrap_or_default();
        if id.is_empty()
            || !id.bytes().all(|b| b.is_ascii_digit())
            || name.is_empty()
            || rtype == "vessel"
            || rtype == "aircraft"
        {
            continue;
        }
        let etype = if rtype == "individual" {
            EntryType::Individual
        } else {
            EntryType::Entity
        };
        let programs = clean_ofac_programs(r.get(3).map(|s| s.as_str()).unwrap_or(""));
        let remarks = r.get(11).map(|s| s.as_str()).unwrap_or("");
        for c in remark_countries(remarks) {
            add_country(&mut countries, id, Some(c));
        }
        let entry = PrimEntry {
            id: id.to_string(),
            name: name.to_string(),
            etype,
            programs,
        };
        if let Some(&existing) = prim_idx.get(id) {
            prim_vec[existing] = entry;
        } else {
            prim_idx.insert(id.to_string(), prim_vec.len());
            prim_vec.push(entry);
        }
    }

    let mut names = Vec::new();
    let push_name = |names: &mut Vec<ListedName>,
                     prim_entry: &PrimEntry,
                     raw_name: &str,
                     countries_map: &HashMap<String, BTreeSet<String>>| {
        if raw_name.is_empty() {
            return;
        }
        let norm = normalize(raw_name);
        if tokens(&norm).is_empty() {
            return;
        }
        let c_str = countries_map
            .get(&prim_entry.id)
            .map(|s| s.iter().cloned().collect::<Vec<_>>().join(","))
            .unwrap_or_default();
        names.push(ListedName {
            uid: format!("{}:{}", list.as_str(), prim_entry.id),
            list,
            etype: prim_entry.etype,
            name: truncate_utf16(raw_name, 300),
            norm: truncate_utf16(&norm, 300),
            countries: c_str,
            programs: prim_entry.programs.clone(),
            primary: truncate_utf16(&prim_entry.name, 300),
        });
    };

    for p in &prim_vec {
        push_name(&mut names, p, &p.name, &countries);
    }
    for r in parse_csv(alt_csv) {
        if let Some(id) = r.first().filter(|s| !s.is_empty()) {
            if let Some(&idx) = prim_idx.get(id.as_str()) {
                let alt_name = r.get(3).map(|s| s.as_str()).unwrap_or("");
                push_name(&mut names, &prim_vec[idx], alt_name, &countries);
            }
        }
    }

    (prim_vec.len(), names)
}

#[inline]
fn contains_ascii_icase(hay: &str, needle: &str) -> bool {
    let hb = hay.as_bytes();
    let nb = needle.as_bytes();
    if nb.is_empty() {
        return true;
    }
    if hb.len() < nb.len() {
        return false;
    }
    hb.windows(nb.len()).any(|w| w.eq_ignore_ascii_case(nb))
}

#[inline]
fn contains_word_ascii_icase(hay: &str, needle: &str) -> bool {
    let hb = hay.as_bytes();
    let nb = needle.as_bytes();
    if hb.len() < nb.len() {
        return false;
    }
    let is_w = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    for i in 0..=hb.len() - nb.len() {
        if hb[i..i + nb.len()].eq_ignore_ascii_case(nb) {
            let left_ok = i == 0 || !is_w(hb[i - 1]);
            let right_ok = i + nb.len() == hb.len() || !is_w(hb[i + nb.len()]);
            if left_ok && right_ok {
                return true;
            }
        }
    }
    false
}

pub fn csl_list(source: &str) -> Option<ListCode> {
    if contains_ascii_icase(source, "treasury") {
        return Some(if contains_ascii_icase(source, "specially designated nationals") {
            ListCode::SDN
        } else {
            ListCode::CONS
        });
    }
    if contains_word_ascii_icase(source, "entity list") {
        return Some(ListCode::EL);
    }
    if contains_ascii_icase(source, "denied persons") {
        return Some(ListCode::DPL);
    }
    None
}

#[inline]
fn any_country(v: &str) -> Option<String> {
    let t = v.trim();
    let b = t.as_bytes();
    if b.len() == 2 && b[0].is_ascii_uppercase() && b[1].is_ascii_uppercase() {
        Some(t.to_string())
    } else {
        country_code(t).map(|s| s.to_string())
    }
}

#[derive(Default)]
pub struct CslReader {
    cols: Option<HashMap<String, usize>>,
    pub entries: Vec<CslEntry>,
}

impl CslReader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn rows(&mut self, rows: &[Vec<String>]) {
        for r in rows {
            let Some(cols) = self.cols.as_ref() else {
                let mut map = HashMap::with_capacity(r.len());
                for (i, h) in r.iter().enumerate() {
                    map.insert(h.trim().to_lowercase(), i);
                }
                self.cols = Some(map);
                continue;
            };

            let get = |k: &str| -> &str {
                cols.get(k)
                    .and_then(|&i| r.get(i))
                    .map(|s| s.trim())
                    .unwrap_or("")
            };

            let Some(list) = csl_list(get("source")) else {
                continue;
            };
            let rtype = get("type").to_lowercase();
            let name = get("name");
            if name.is_empty() || rtype == "vessel" || rtype == "aircraft" {
                continue;
            }

            let mut countries: BTreeSet<String> = BTreeSet::new();
            for a in get("addresses").split(';').map(str::trim).filter(|s| !s.is_empty()) {
                if let Some(last) = a.split(',').map(str::trim).filter(|s| !s.is_empty()).last() {
                    if let Some(c) = any_country(last) {
                        countries.insert(c);
                    }
                }
            }
            for k in ["citizenships", "nationalities"] {
                for v in get(k).split(';').map(str::trim).filter(|s| !s.is_empty()) {
                    if let Some(c) = any_country(v) {
                        countries.insert(c);
                    }
                }
            }
            for v in get("places_of_birth")
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let last = v.rsplit(',').next().unwrap_or("");
                if let Some(c) = any_country(last) {
                    countries.insert(c);
                }
            }
            for c in remark_countries(get("remarks")) {
                countries.insert(c.to_string());
            }

            let id = {
                let en = get("entity_number");
                if !en.is_empty() {
                    en.to_string()
                } else {
                    let uid = get("_id");
                    if !uid.is_empty() {
                        uid.to_string()
                    } else {
                        name.to_string()
                    }
                }
            };

            let etype = if rtype == "individual" {
                EntryType::Individual
            } else if rtype == "entity" || list == ListCode::SDN || list == ListCode::CONS {
                EntryType::Entity
            } else {
                EntryType::Any
            };

            let alt: Vec<String> = get("alt_names")
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect();

            let programs_joined = get("programs")
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", ");

            self.entries.push(CslEntry {
                id,
                list,
                etype,
                name: name.to_string(),
                alt,
                countries: countries.into_iter().collect(),
                programs: truncate_utf16(&programs_joined, 200),
            });
        }
    }

    pub fn push_csv_text_chunked(&mut self, csv_text: &str, chunk_bytes: usize) {
        let mut csv = CsvReader::new();
        let bytes = csv_text.as_bytes();
        let mut pos = 0usize;
        while pos < bytes.len() {
            let mut end = (pos + chunk_bytes).min(bytes.len());
            while end < bytes.len() && !csv_text.is_char_boundary(end) {
                end += 1;
            }
            let chunk_rows = csv.push(&csv_text[pos..end]);
            self.rows(&chunk_rows);
            pos = end;
        }
        let tail_rows = csv.finish();
        self.rows(&tail_rows);
    }
}

pub fn parse_csl_csv(csv_text: &str) -> CslNamesResult {
    let mut reader = CslReader::new();
    reader.push_csv_text_chunked(csv_text, 65536);
    csl_names(&reader.entries)
}

pub fn csl_names(entries: &[CslEntry]) -> CslNamesResult {
    let mut names = Vec::with_capacity(entries.len() * 2);
    let (mut sdn, mut cons, mut el, mut dpl) = (0usize, 0usize, 0usize, 0usize);

    for e in entries {
        match e.list {
            ListCode::SDN => sdn += 1,
            ListCode::CONS => cons += 1,
            ListCode::EL => el += 1,
            ListCode::DPL => dpl += 1,
        }
        let countries_joined = e.countries.join(",");
        let uid = format!("{}:{}", e.list.as_str(), e.id);
        let primary_trunc = truncate_utf16(&e.name, 300);

        for raw in std::iter::once(&e.name).chain(e.alt.iter()) {
            let norm = normalize(raw);
            if tokens(&norm).is_empty() {
                continue;
            }
            names.push(ListedName {
                uid: uid.clone(),
                list: e.list,
                etype: e.etype,
                name: truncate_utf16(raw, 300),
                norm: truncate_utf16(&norm, 300),
                countries: countries_joined.clone(),
                programs: e.programs.clone(),
                primary: primary_trunc.clone(),
            });
        }
    }

    CslNamesResult {
        sdn,
        cons,
        el,
        dpl,
        names,
    }
}

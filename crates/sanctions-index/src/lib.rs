pub mod csl;
pub mod format;
pub mod normalize;
pub mod screen;
pub mod translit;

pub use csl::{
    csl_list, csl_names, parse_csl_csv, parse_csv, parse_list, CslEntry, CslNamesResult, CslReader,
    CsvReader, EntryType, ListCode, ListedName,
};
pub use format::{build_index_bin, IndexHeader, LoadedIndex, HCSX_MAGIC, HCSX_VERSION};
pub use normalize::{
    country_code, has_non_latin, jaro_winkler, name_score, normalize, phonetic_key,
    remark_countries, to_alpha2, tokens, NAME_MIN, WORD_MIN,
};
pub use screen::{
    screen_one, ListedNameView, MatchLevel, MatchResult, ScreenQuery, ScreeningScratch,
};
pub use translit::{transliterate_to_latin, transliteration_variants, TransliterationResult};

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use sha2::{Digest, Sha256};
    use std::collections::HashMap;
    use std::path::PathBuf;

    fn corpus_dir() -> PathBuf {
        if let Ok(d) = std::env::var("HC_M3_CORPUS_DIR") {
            return PathBuf::from(d);
        }
        std::env::temp_dir().join("hc-m3-corpus")
    }

    #[derive(Deserialize)]
    struct Vectors {
        #[serde(rename = "nameScoreCases")]
        name_score_cases: Vec<NameScoreCase>,
        #[serde(rename = "remarkCountriesCases")]
        remark_countries_cases: Vec<RemarkCountriesCase>,
        #[serde(rename = "countryCodeCases")]
        country_code_cases: Vec<CountryCodeCase>,
        #[serde(rename = "ofacBaseFiles")]
        ofac_base_files: OfacFiles,
        #[serde(rename = "ofacScreenCases")]
        ofac_screen_cases: Vec<OfacScreenCase>,
        #[serde(rename = "commonNamesLoggedOnly")]
        common_names_logged_only: Vec<String>,
        #[serde(rename = "csvParseVectors")]
        csv_parse_vectors: CsvParseVectors,
        #[serde(rename = "cslVectors")]
        csl_vectors: CslVectors,
    }

    #[derive(Deserialize)]
    struct NameScoreCase {
        a: String,
        b: String,
        op: String,
        expected: f64,
        #[serde(default)]
        note: String,
    }

    #[derive(Deserialize)]
    struct RemarkCountriesCase {
        remarks: String,
        expected: Vec<String>,
    }

    #[derive(Deserialize)]
    struct CountryCodeCase {
        name: String,
        expected: Option<String>,
    }

    #[derive(Deserialize)]
    struct OfacFiles {
        prim: String,
        alt: String,
        add: String,
    }

    #[derive(Deserialize)]
    struct OfacScreenCase {
        name: String,
        countries: Vec<String>,
        etype: EntryType,
        #[serde(rename = "expectedCount")]
        expected_count: usize,
        #[serde(rename = "expectedLevel")]
        expected_level: Option<MatchLevel>,
    }

    #[derive(Deserialize)]
    struct CsvParseVectors {
        #[serde(rename = "ofacEdgeCsv")]
        ofac_edge_csv: String,
        #[serde(rename = "expectedRow1Slice3")]
        expected_row1_slice3: Vec<String>,
        #[serde(rename = "vesselFilterFiles")]
        vessel_filter_files: OfacFiles,
        #[serde(rename = "expectedVesselFilteredEntries")]
        expected_vessel_filtered_entries: usize,
        #[serde(rename = "expectedVesselFilteredNames")]
        expected_vessel_filtered_names: Vec<String>,
        #[serde(rename = "chunkedCsvText")]
        chunked_csv_text: String,
        #[serde(rename = "chunkPieceSizes")]
        chunk_piece_sizes: Vec<usize>,
        #[serde(rename = "expectedChunkedRows")]
        expected_chunked_rows: Vec<Vec<String>>,
    }

    #[derive(Deserialize)]
    struct CslVectors {
        #[serde(rename = "smallCslCsv")]
        small_csl_csv: String,
        #[serde(rename = "expectedRows")]
        expected_rows: HashMap<String, serde_json::Value>,
        #[serde(rename = "excludedNames")]
        excluded_names: Vec<String>,
        #[serde(rename = "screenCases")]
        screen_cases: Vec<CslScreenCase>,
    }

    #[derive(Deserialize)]
    struct CslScreenCase {
        name: String,
        countries: Vec<String>,
        etype: EntryType,
        #[serde(rename = "expectedCount")]
        expected_count: Option<usize>,
        #[serde(rename = "expectedLevel")]
        expected_level: Option<MatchLevel>,
        #[serde(rename = "expectedList")]
        expected_list: Option<ListCode>,
    }

    #[derive(Deserialize)]
    struct BatchCreator {
        id: String,
        names: Vec<String>,
        countries: Vec<String>,
        etype: EntryType,
    }

    #[test]
    fn verify_sanctions_vectors_62() {
        let vec_path = corpus_dir().join("sanctions-vectors.json");
        assert!(vec_path.exists(), "missing {:?}", vec_path);
        let vecs: Vectors = serde_json::from_str(&std::fs::read_to_string(&vec_path).unwrap()).unwrap();

        let mut checks = 0usize;

        // 1. nameScore
        for tc in &vecs.name_score_cases {
            let na = normalize(&tc.a);
            let nb = normalize(&tc.b);
            let ta = tokens(&na);
            let tb = tokens(&nb);
            let score = name_score(&ta, &tb);
            if tc.op == "eq" {
                assert_eq!(score, tc.expected, "nameScore({}, {}): {}", tc.a, tc.b, tc.note);
            } else if tc.op == "gte" {
                assert!(
                    score >= tc.expected,
                    "nameScore({}, {})={} < {}: {}",
                    tc.a,
                    tc.b,
                    score,
                    tc.expected,
                    tc.note
                );
            }
            checks += 1;
        }

        // 2. remarkCountries & countryCode
        for rc in &vecs.remark_countries_cases {
            let mut got: Vec<String> = remark_countries(&rc.remarks)
                .into_iter()
                .map(|s| s.to_string())
                .collect();
            got.sort();
            assert_eq!(got, rc.expected);
            checks += 1;
        }
        for cc in &vecs.country_code_cases {
            assert_eq!(
                country_code(&cc.name),
                cc.expected.as_deref(),
                "countryCode({})",
                cc.name
            );
            checks += 1;
        }

        // 3. OFAC parseList + screen cases via HCSX binary index
        let (ofac_entries, ofac_names) = parse_list(
            ListCode::SDN,
            &vecs.ofac_base_files.prim,
            &vecs.ofac_base_files.alt,
            &vecs.ofac_base_files.add,
        );
        let ofac_bin = build_index_bin(ofac_entries, &ofac_names);
        let ofac_ix = LoadedIndex::from_bytes(&ofac_bin).unwrap();
        let mut scratch = ScreeningScratch::new();

        for sc in &vecs.ofac_screen_cases {
            let names = vec![sc.name.clone()];
            let q = ScreenQuery {
                names: &names,
                countries: &sc.countries,
                etype: sc.etype,
                expand_non_latin: false,
            };
            let m = screen_one(&ofac_ix, &q, &mut scratch);
            assert_eq!(
                m.len(),
                sc.expected_count,
                "ofac screen({}, {:?}, {:?})",
                sc.name,
                sc.countries,
                sc.etype
            );
            if let Some(lvl) = sc.expected_level {
                assert_eq!(m[0].level, lvl, "ofac level({})", sc.name);
            }
            checks += 1;
        }
        for cn in &vecs.common_names_logged_only {
            let names = vec![cn.clone()];
            let countries = vec!["GB".to_string()];
            let q = ScreenQuery {
                names: &names,
                countries: &countries,
                etype: EntryType::Individual,
                expand_non_latin: false,
            };
            let m = screen_one(&ofac_ix, &q, &mut scratch);
            assert!(
                m.iter().all(|x| x.level == MatchLevel::Logged),
                "common name {cn} must only be logged"
            );
            checks += 1;
        }

        // 4. CSV edge cases & vessel filtering & chunk invariance
        let edge_rows = parse_csv(&vecs.csv_parse_vectors.ofac_edge_csv);
        assert_eq!(edge_rows[1][..3], vecs.csv_parse_vectors.expected_row1_slice3[..]);
        checks += 1;

        let vf = parse_list(
            ListCode::SDN,
            &vecs.csv_parse_vectors.vessel_filter_files.prim,
            &vecs.csv_parse_vectors.vessel_filter_files.alt,
            &vecs.csv_parse_vectors.vessel_filter_files.add,
        );
        assert_eq!(vf.0, vecs.csv_parse_vectors.expected_vessel_filtered_entries);
        let vf_names: Vec<String> = vf.1.into_iter().map(|x| x.name).collect();
        assert_eq!(vf_names, vecs.csv_parse_vectors.expected_vessel_filtered_names);
        checks += 1;

        let whole_rows = parse_csv(&vecs.csv_parse_vectors.chunked_csv_text);
        assert_eq!(whole_rows, vecs.csv_parse_vectors.expected_chunked_rows);
        for &size in &vecs.csv_parse_vectors.chunk_piece_sizes {
            let mut r = CsvReader::new();
            let mut rows = Vec::new();
            let chars: Vec<char> = vecs.csv_parse_vectors.chunked_csv_text.chars().collect();
            for chunk in chars.chunks(size) {
                let s: String = chunk.iter().collect();
                rows.extend(r.push(&s));
            }
            rows.extend(r.finish());
            assert_eq!(rows, whole_rows, "CsvReader chunk size {size}");
            checks += 1;
        }

        // 5. CSL parsing + screening cases
        let mut csl = CslReader::new();
        csl.push_csv_text_chunked(&vecs.csl_vectors.small_csl_csv, 777);
        let parsed_csl = csl_names(&csl.entries);
        let by_name: HashMap<String, ListedName> = parsed_csl
            .names
            .iter()
            .map(|n| (n.name.clone(), n.clone()))
            .collect();
        for (name, exp) in &vecs.csl_vectors.expected_rows {
            let got = by_name.get(name).expect(name);
            let got_val = serde_json::to_value(got).unwrap();
            for (k, v) in exp.as_object().unwrap() {
                assert_eq!(&got_val[k], v, "CSL {name}.{k}");
            }
            checks += 1;
        }
        for ex in &vecs.csl_vectors.excluded_names {
            assert!(!by_name.contains_key(ex), "CSL excluded {ex}");
            checks += 1;
        }

        let csl_bin = build_index_bin(csl.entries.len(), &parsed_csl.names);
        let csl_ix = LoadedIndex::from_bytes(&csl_bin).unwrap();
        for sc in &vecs.csl_vectors.screen_cases {
            let names = vec![sc.name.clone()];
            let q = ScreenQuery {
                names: &names,
                countries: &sc.countries,
                etype: sc.etype,
                expand_non_latin: false,
            };
            let m = screen_one(&csl_ix, &q, &mut scratch);
            if sc.expected_count == Some(0) {
                assert_eq!(m.len(), 0, "csl screen({}) expected 0", sc.name);
            } else {
                let want_list = sc.expected_list.unwrap();
                let want_lvl = sc.expected_level.unwrap();
                assert!(
                    m.iter().any(|x| x.name.list == want_list && x.level == want_lvl),
                    "csl screen({}, {:?}) expected {:?}/{:?}, got {:?}",
                    sc.name,
                    sc.countries,
                    want_list,
                    want_lvl,
                    m
                );
            }
            checks += 1;
        }

        assert_eq!(checks, 62);
    }

    #[test]
    fn verify_csl_15000_and_batch_300_exact_digest() {
        let dir = corpus_dir();
        let csv_path = dir.join("csl-15000.csv");
        let batch_path = dir.join("batch-300.json");
        assert!(csv_path.exists(), "missing {:?}", csv_path);
        assert!(batch_path.exists(), "missing {:?}", batch_path);

        let csv_text = std::fs::read_to_string(&csv_path).unwrap();
        let mut reader = CslReader::new();
        reader.push_csv_text_chunked(&csv_text, 65536);
        let parsed = csl_names(&reader.entries);

        assert_eq!(reader.entries.len(), 15000);
        assert_eq!(parsed.sdn, 6500);
        assert_eq!(parsed.cons, 2000);
        assert_eq!(parsed.el, 4500);
        assert_eq!(parsed.dpl, 2000);
        assert_eq!(parsed.names.len(), 22471);

        let bin = build_index_bin(reader.entries.len(), &parsed.names);
        let ix = LoadedIndex::from_bytes(&bin).unwrap();
        assert_eq!(ix.header.entry_count, 15000);
        assert_eq!(ix.header.name_count, 22471);

        let batch: Vec<BatchCreator> =
            serde_json::from_str(&std::fs::read_to_string(&batch_path).unwrap()).unwrap();
        assert_eq!(batch.len(), 300);

        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct CompactMatch<'a> {
            uid: &'a str,
            list: ListCode,
            norm: &'a str,
            #[serde(serialize_with = "serialize_score_js")]
            score: f64,
            country_match: bool,
            level: MatchLevel,
            screened: &'a str,
        }

        fn serialize_score_js<S: serde::Serializer>(v: &f64, s: S) -> Result<S::Ok, S::Error> {
            if v.is_finite() && *v == (*v as i64) as f64 {
                s.serialize_i64(*v as i64)
            } else {
                s.serialize_f64(*v)
            }
        }

        #[derive(serde::Serialize)]
        struct CompactCreator<'a> {
            id: &'a str,
            matches: Vec<CompactMatch<'a>>,
        }

        let mut scratch = ScreeningScratch::new();
        let mut results_per_creator = Vec::with_capacity(batch.len());
        let mut hit_creators = 0usize;
        let mut total_matches = 0usize;

        for c in &batch {
            let q = ScreenQuery {
                names: &c.names,
                countries: &c.countries,
                etype: c.etype,
                expand_non_latin: true,
            };
            let matches = screen_one(&ix, &q, &mut scratch);
            if !matches.is_empty() {
                hit_creators += 1;
                total_matches += matches.len();
            }
            results_per_creator.push(matches);
        }

        let compact: Vec<CompactCreator<'_>> = batch
            .iter()
            .zip(results_per_creator.iter())
            .map(|(c, ms)| CompactCreator {
                id: &c.id,
                matches: ms
                    .iter()
                    .map(|m| CompactMatch {
                        uid: &m.name.uid,
                        list: m.name.list,
                        norm: &m.name.norm,
                        score: m.score,
                        country_match: m.country_match,
                        level: m.level,
                        screened: &m.screened,
                    })
                    .collect(),
            })
            .collect();

        let json_str = serde_json::to_string(&compact).unwrap();
        let sha_hex: String = Sha256::digest(json_str.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();

        assert_eq!(hit_creators, 120, "hit_creators");
        assert_eq!(total_matches, 1196, "total_matches");
        assert_eq!(
            sha_hex,
            "b7d9cb6ea148acc934ac4ac207f724495d9a6de85d0c87a4fb04963aba416702",
            "resultsSha256 mismatch"
        );
    }
}

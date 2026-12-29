use crate::html_pipe::{
    clean_css_inline_maps, clean_html, is_map_comment_value, may_have_inline_map, scan_html,
    script_kind, CleanMapResult, HtmlElement, OffsetMapper,
};
use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast::{CommentContent, CommentPosition};
use oxc_ast_visit::{walk, Visit};
use oxc_codegen::{Codegen, CodegenOptions, CommentOptions, LegalComment};
use oxc_minifier::{
    CompressOptions, CompressOptionsKeepNames, MangleOptions, MangleOptionsKeepNames, Minifier,
    MinifierOptions,
};
use oxc_parser::{config::TokensParserConfig, Kind, ParseOptions, Parser};
use oxc_span::{GetSpan, SourceType};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

// ============================================================================
// 1. Helpers & Module Detection
// ============================================================================

fn contains_ascii_icase(haystack: &str, needle: &str) -> bool {
    let hb = haystack.as_bytes();
    let nb = needle.as_bytes();
    if nb.is_empty() {
        return true;
    }
    if hb.len() < nb.len() {
        return false;
    }
    hb.windows(nb.len()).any(|w| w.eq_ignore_ascii_case(nb))
}

struct ImportMetaFinder(bool);
impl<'a> Visit<'a> for ImportMetaFinder {
    fn visit_meta_property(&mut self, it: &MetaProperty<'a>) {
        if it.meta.name.as_str() == "import" {
            self.0 = true;
        }
    }
}

fn program_is_esm(program: &Program<'_>) -> bool {
    let has_esm_stmt = program.body.iter().any(|s| {
        matches!(
            s,
            Statement::ImportDeclaration(_)
                | Statement::ExportNamedDeclaration(_)
                | Statement::ExportDefaultDeclaration(_)
                | Statement::ExportAllDeclaration(_)
        )
    });
    if has_esm_stmt {
        return true;
    }
    let mut finder = ImportMetaFinder(false);
    finder.visit_program(program);
    finder.0
}

pub fn is_module(text: &str) -> bool {
    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, text, SourceType::mjs())
        .with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        })
        .parse();
    if ret.panicked || ret.diagnostics.has_errors() {
        return false;
    }
    program_is_esm(&ret.program)
}

pub fn looks_minified(text: &str) -> bool {
    let u16_len = text.encode_utf16().count();
    if u16_len < 4000 {
        return false;
    }
    let lines = text.split('\n').count().max(1);
    (u16_len as f64) / (lines as f64) > 400.0
}

// ============================================================================
// 2. Minification (oxc_minifier + oxc_codegen)
// ============================================================================

fn run_oxc_minify_pass<'a>(
    allocator: &'a Allocator,
    text: &'a str,
    program: &mut Program<'a>,
    module: bool,
) -> String {
    // Preserve `@cc_on` comments alongside `/*!`, `@license`, `@preserve`.
    for c in program.comments.iter_mut() {
        let s = c.span.start as usize;
        let e = c.span.end as usize;
        if s <= e && e <= text.len() && contains_ascii_icase(&text[s..e], "@cc_on") {
            c.content = CommentContent::Legal;
            c.position = CommentPosition::Leading;
        }
    }

    let min_opts = MinifierOptions {
        compress: Some(CompressOptions {
            keep_names: CompressOptionsKeepNames::all_true(),
            ..CompressOptions::smallest()
        }),
        mangle: Some(MangleOptions {
            top_level: Some(module),
            keep_names: MangleOptionsKeepNames {
                function: true,
                class: true,
            },
            ..MangleOptions::default()
        }),
    };
    let min_ret = Minifier::new(min_opts).minify(allocator, program);

    let codegen_opts = CodegenOptions {
        minify: true,
        comments: CommentOptions {
            normal: false,
            jsdoc: false,
            annotation: false,
            legal: LegalComment::Inline,
        },
        ..CodegenOptions::minify()
    };
    Codegen::new()
        .with_options(codegen_opts)
        .with_source_text(text)
        .with_scoping(min_ret.scoping)
        .with_private_member_mappings(min_ret.class_private_mappings)
        .build(program)
        .code
}

pub fn minify_script(text: &str) -> Option<String> {
    // Parse once as ESM; if the file is an ES module, reuse its AST directly without re-parsing.
    // Drop the bump Allocator before follow-up passes so peak Wasm linear memory stays minimal.
    let (mut code, source_type) = {
        let mjs_alloc = Allocator::default();
        let mut mjs_ret = Parser::new(&mjs_alloc, text, SourceType::mjs())
            .with_options(ParseOptions {
                preserve_parens: false,
                ..ParseOptions::default()
            })
            .parse();
        if !mjs_ret.panicked && !mjs_ret.diagnostics.has_errors() && program_is_esm(&mjs_ret.program) {
            let out = run_oxc_minify_pass(&mjs_alloc, text, &mut mjs_ret.program, true);
            (out, SourceType::mjs())
        } else {
            drop(mjs_ret);
            drop(mjs_alloc);
            let script_st = SourceType::default().with_script(true);
            let script_alloc = Allocator::default();
            let mut script_ret = Parser::new(&script_alloc, text, script_st)
                .with_options(ParseOptions {
                    preserve_parens: false,
                    ..ParseOptions::default()
                })
                .parse();
            if script_ret.panicked || script_ret.diagnostics.has_errors() {
                return None;
            }
            let out = run_oxc_minify_pass(&script_alloc, text, &mut script_ret.program, false);
            (out, script_st)
        }
    };

    code = rewrite_dynamic_import_backticks(code, source_type);

    if may_have_inline_map(&code) {
        let cleaned = clean_js_inline_maps(&code);
        if cleaned.found {
            code = cleaned.text?;
        }
    }

    if code.is_empty() || code.encode_utf16().count() >= text.encode_utf16().count() {
        return None;
    }
    Some(code)
}

fn template_raw_to_quoted_string(raw: &str) -> String {
    let mut unquoted = String::with_capacity(raw.len());
    let mut single_count = 0usize;
    let mut double_count = 0usize;
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            match next {
                b'`' => {
                    unquoted.push('`');
                    i += 2;
                }
                b'$' if i + 2 < bytes.len() && bytes[i + 2] == b'{' => {
                    unquoted.push_str("${");
                    i += 3;
                }
                b'\'' => {
                    single_count += 1;
                    unquoted.push('\'');
                    i += 2;
                }
                b'"' => {
                    double_count += 1;
                    unquoted.push('"');
                    i += 2;
                }
                b'\n' => {
                    i += 2;
                }
                b'\r' => {
                    i += if i + 2 < bytes.len() && bytes[i + 2] == b'\n' { 3 } else { 2 };
                }
                _ => {
                    unquoted.push('\\');
                    let ch = raw[i + 1..].chars().next().unwrap();
                    unquoted.push(ch);
                    i += 1 + ch.len_utf8();
                }
            }
        } else if b == b'\r' {
            unquoted.push_str("\\n");
            i += if i + 1 < bytes.len() && bytes[i + 1] == b'\n' { 2 } else { 1 };
        } else if b == b'\n' {
            unquoted.push_str("\\n");
            i += 1;
        } else if b == b'\'' {
            single_count += 1;
            unquoted.push('\'');
            i += 1;
        } else if b == b'"' {
            double_count += 1;
            unquoted.push('"');
            i += 1;
        } else {
            let ch = raw[i..].chars().next().unwrap();
            if ch == '\u{2028}' {
                unquoted.push_str("\\u2028");
            } else if ch == '\u{2029}' {
                unquoted.push_str("\\u2029");
            } else {
                unquoted.push(ch);
            }
            i += ch.len_utf8();
        }
    }

    let quote = if double_count > single_count { '\'' } else { '"' };
    let mut out = String::with_capacity(unquoted.len() + 2);
    out.push(quote);
    let ub = unquoted.as_bytes();
    let mut j = 0usize;
    while j < ub.len() {
        let ch = ub[j];
        if ch == b'\\' && j + 1 < ub.len() {
            out.push('\\');
            let next_ch = unquoted[j + 1..].chars().next().unwrap();
            out.push(next_ch);
            j += 1 + next_ch.len_utf8();
        } else if ch == quote as u8 {
            out.push('\\');
            out.push(quote);
            j += 1;
        } else {
            let c = unquoted[j..].chars().next().unwrap();
            out.push(c);
            j += c.len_utf8();
        }
    }
    out.push(quote);
    out
}

struct DynamicImportQuoteFixer {
    edits: Vec<(usize, usize, String)>,
}

impl<'a> Visit<'a> for DynamicImportQuoteFixer {
    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        if let Expression::TemplateLiteral(tpl) = &it.source {
            if tpl.expressions.is_empty() && tpl.quasis.len() == 1 {
                if let Some(quasi) = tpl.quasis.first() {
                    if quasi.value.cooked.is_some() {
                        self.edits.push((
                            tpl.span.start as usize,
                            tpl.span.end as usize,
                            template_raw_to_quoted_string(quasi.value.raw.as_str()),
                        ));
                    }
                }
            }
        }
        walk::walk_import_expression(self, it);
    }
}

fn rewrite_dynamic_import_backticks(code: String, source_type: SourceType) -> String {
    if !code.contains('`') || !code.contains("import") {
        return code;
    }
    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, &code, source_type)
        .with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        })
        .parse();
    if ret.panicked || ret.diagnostics.has_errors() {
        return code;
    }
    let mut fixer = DynamicImportQuoteFixer { edits: Vec::new() };
    fixer.visit_program(&ret.program);
    if fixer.edits.is_empty() {
        return code;
    }
    fixer.edits.sort_unstable_by_key(|(s, _, _)| *s);
    let mut out = String::with_capacity(code.len());
    let mut at = 0usize;
    for (start, end, rep) in fixer.edits {
        if start < at || end > code.len() || start > end {
            continue;
        }
        out.push_str(&code[at..start]);
        out.push_str(&rep);
        at = end;
    }
    out.push_str(&code[at..]);
    out
}

// ============================================================================
// 3. Token-Equivalent Inline Source Map Removal (JS)
// ============================================================================

fn parse_js_for_lex<'a>(
    allocator: &'a Allocator,
    text: &'a str,
) -> Option<oxc_parser::ParserReturn<'a>> {
    for (st, allow_ret) in [
        (SourceType::mjs(), false),
        (SourceType::default().with_script(true), true),
    ] {
        let ret = Parser::new(allocator, text, st)
            .with_options(ParseOptions {
                allow_return_outside_function: allow_ret,
                preserve_parens: false,
                ..ParseOptions::default()
            })
            .with_config(TokensParserConfig)
            .parse();
        if !ret.panicked && !ret.diagnostics.has_errors() {
            return Some(ret);
        }
    }
    None
}

fn non_trivia_tokens_equal(
    a_src: &str,
    a_toks: &[oxc_parser::Token],
    b_src: &str,
    b_toks: &[oxc_parser::Token],
) -> bool {
    let mut ai = a_toks
        .iter()
        .filter(|t| !matches!(t.kind(), Kind::Skip | Kind::Eof | Kind::HashbangComment));
    let mut bi = b_toks
        .iter()
        .filter(|t| !matches!(t.kind(), Kind::Skip | Kind::Eof | Kind::HashbangComment));
    loop {
        match (ai.next(), bi.next()) {
            (None, None) => return true,
            (Some(ta), Some(tb)) => {
                if ta.kind() != tb.kind() {
                    return false;
                }
                let sa = &a_src[ta.start() as usize..ta.end() as usize];
                let sb = &b_src[tb.start() as usize..tb.end() as usize];
                if sa != sb {
                    return false;
                }
            }
            _ => return false,
        }
    }
}

pub fn clean_js_inline_maps(text: &str) -> CleanMapResult {
    if !may_have_inline_map(text) {
        return CleanMapResult {
            found: false,
            text: Some(text.to_string()),
            left: Vec::new(),
        };
    }

    let alloc_before = Allocator::default();
    let Some(before) = parse_js_for_lex(&alloc_before, text) else {
        return CleanMapResult {
            found: true,
            text: None,
            left: Vec::new(),
        };
    };

    let mut maps = Vec::new();
    for c in &before.program.comments {
        let cs = c.content_span();
        let val = &text[cs.start as usize..cs.end as usize];
        if is_map_comment_value(val) {
            maps.push((*c, val));
        }
    }
    if maps.is_empty() {
        return CleanMapResult {
            found: false,
            text: Some(text.to_string()),
            left: Vec::new(),
        };
    }

    let mut out = String::with_capacity(text.len());
    let mut at = 0usize;
    for (c, val) in &maps {
        let start = c.span.start as usize;
        let end = c.span.end as usize;
        let fill = if c.is_block() {
            if val.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
                "\n"
            } else {
                " "
            }
        } else {
            ""
        };
        out.push_str(&text[at..start]);
        out.push_str(fill);
        at = end;
    }
    out.push_str(&text[at..]);

    let alloc_after = Allocator::default();
    let Some(after) = parse_js_for_lex(&alloc_after, &out) else {
        return CleanMapResult {
            found: true,
            text: None,
            left: Vec::new(),
        };
    };
    if !non_trivia_tokens_equal(text, &before.tokens, &out, &after.tokens) {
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

pub fn clean_inline_maps(text: &str, kind: &str) -> CleanMapResult {
    match kind {
        "html" => clean_html(text, &clean_js_inline_maps),
        "css" => clean_css_inline_maps(text),
        _ => clean_js_inline_maps(text),
    }
}

// ============================================================================
// 4. Runtime Integrity Detection (`integrityUse`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IntegrityFinding {
    pub line: usize,
    pub what: String,
}

fn is_integrity_prop_key(key: &PropertyKey<'_>) -> bool {
    match key {
        PropertyKey::StaticIdentifier(id) => id.name.as_str().eq_ignore_ascii_case("integrity"),
        PropertyKey::StringLiteral(s) => s.value.as_str().eq_ignore_ascii_case("integrity"),
        _ => false,
    }
}

fn is_integrity_member_expr(me: &MemberExpression<'_>) -> bool {
    match me {
        MemberExpression::StaticMemberExpression(s) => {
            s.property.name.as_str().eq_ignore_ascii_case("integrity")
        }
        MemberExpression::ComputedMemberExpression(c) => {
            if let Expression::StringLiteral(s) = &c.expression {
                s.value.as_str().eq_ignore_ascii_case("integrity")
            } else {
                false
            }
        }
        _ => false,
    }
}

fn expr_is_constant(expr: &Expression<'_>) -> bool {
    match expr {
        Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BigIntLiteral(_) => true,
        Expression::StringLiteral(_) | Expression::RegExpLiteral(_) => false,
        Expression::Identifier(id) => {
            matches!(id.name.as_str(), "undefined" | "NaN" | "Infinity")
        }
        Expression::UnaryExpression(u) => u.operator != UnaryOperator::Typeof,
        Expression::UpdateExpression(_) => true,
        Expression::BinaryExpression(b) => {
            if b.operator == BinaryOperator::Addition {
                expr_is_constant(&b.left) && expr_is_constant(&b.right)
            } else {
                true
            }
        }
        Expression::LogicalExpression(l) => expr_is_constant(&l.left) && expr_is_constant(&l.right),
        Expression::ConditionalExpression(c) => {
            expr_is_constant(&c.consequent) && expr_is_constant(&c.alternate)
        }
        Expression::ParenthesizedExpression(p) => expr_is_constant(&p.expression),
        _ => false,
    }
}

struct IntegrityVisitor<'src> {
    src: &'src str,
    mapper: &'src OffsetMapper<'src>,
    key_spans: HashSet<(u32, u32)>,
    call_first_arg_spans: HashSet<(u32, u32)>,
    best: Option<(u32, IntegrityFinding)>,
    stray_literals: Vec<(u32, u32)>,
}

impl<'src> IntegrityVisitor<'src> {
    fn record(&mut self, span: oxc_span::Span, what: &str) {
        if self.best.as_ref().is_some_and(|(s, _)| *s <= span.start) {
            return;
        }
        let line = self.mapper.line_at_byte(span.start as usize);
        let start = span.start as usize;
        let end = (span.end as usize).min(self.src.len());
        // Truncate snippet to at most 80 UTF-16 code units, matching `text.slice(n.start, Math.min(n.end, n.start + 80))`
        let mut snippet = String::new();
        let mut u16_count = 0usize;
        for ch in self.src[start..end].chars() {
            let w = ch.len_utf16();
            if u16_count + w > 80 {
                break;
            }
            snippet.push(ch);
            u16_count += w;
        }
        self.best = Some((
            span.start,
            IntegrityFinding {
                line,
                what: format!("{what}: {snippet}"),
            },
        ));
    }
}

impl<'a> Visit<'a> for IntegrityVisitor<'_> {
    fn visit_binding_property(&mut self, it: &BindingProperty<'a>) {
        // ObjectPattern property is a read, not a set; mark its key span so it isn't flagged as a stray string.
        let ks = it.key.span();
        self.key_spans.insert((ks.start, ks.end));
        walk::walk_binding_property(self, it);
    }

    fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
        let ks = it.key.span();
        self.key_spans.insert((ks.start, ks.end));
        if is_integrity_prop_key(&it.key) && !expr_is_constant(&it.value) {
            self.record(
                it.span,
                "an \"integrity\" set to a value that is not a constant number or flag",
            );
        }
        walk::walk_object_property(self, it);
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        let ks = it.key.span();
        self.key_spans.insert((ks.start, ks.end));
        if is_integrity_prop_key(&it.key)
            && it.value.as_ref().is_some_and(|v| !expr_is_constant(v))
        {
            self.record(
                it.span,
                "an \"integrity\" class field or accessor that is not a constant number or flag",
            );
        }
        walk::walk_property_definition(self, it);
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        let ks = it.key.span();
        self.key_spans.insert((ks.start, ks.end));
        if is_integrity_prop_key(&it.key) {
            self.record(
                it.span,
                "an \"integrity\" class field or accessor that is not a constant number or flag",
            );
        }
        walk::walk_method_definition(self, it);
    }

    fn visit_member_expression(&mut self, it: &MemberExpression<'a>) {
        match it {
            MemberExpression::StaticMemberExpression(s) => {
                self.key_spans
                    .insert((s.property.span.start, s.property.span.end));
            }
            MemberExpression::ComputedMemberExpression(c) => {
                let ps = c.expression.span();
                self.key_spans.insert((ps.start, ps.end));
            }
            MemberExpression::PrivateFieldExpression(p) => {
                self.key_spans.insert((p.field.span.start, p.field.span.end));
            }
        }
        walk::walk_member_expression(self, it);
    }

    fn visit_assignment_expression(&mut self, it: &AssignmentExpression<'a>) {
        if let AssignmentTarget::ComputedMemberExpression(c) = &it.left {
            let ps = c.expression.span();
            self.key_spans.insert((ps.start, ps.end));
            if let Expression::StringLiteral(s) = &c.expression {
                if s.value.as_str().eq_ignore_ascii_case("integrity")
                    && matches!(it.operator, AssignmentOperator::Assign | AssignmentOperator::Addition | AssignmentOperator::LogicalAnd | AssignmentOperator::LogicalOr | AssignmentOperator::LogicalNullish)
                    && !expr_is_constant(&it.right)
                {
                    self.record(
                        it.span,
                        "an \"integrity\" set to a value that is not a constant number or flag",
                    );
                }
            }
        } else if let AssignmentTarget::StaticMemberExpression(s) = &it.left {
            self.key_spans
                .insert((s.property.span.start, s.property.span.end));
            if s.property.name.as_str().eq_ignore_ascii_case("integrity")
                && matches!(it.operator, AssignmentOperator::Assign | AssignmentOperator::Addition | AssignmentOperator::LogicalAnd | AssignmentOperator::LogicalOr | AssignmentOperator::LogicalNullish)
                && !expr_is_constant(&it.right)
            {
                self.record(
                    it.span,
                    "an \"integrity\" set to a value that is not a constant number or flag",
                );
            }
        }
        let _ = is_integrity_member_expr;
        walk::walk_assignment_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        if let Some(arg0) = it.arguments.first() {
            let s0 = arg0.span();
            self.call_first_arg_spans.insert((s0.start, s0.end));
            if let Argument::StringLiteral(lit) = arg0 {
                if lit.value.as_str().eq_ignore_ascii_case("integrity") {
                    let is_const = match it.arguments.get(1) {
                        None => true,
                        Some(arg1) => match arg1.as_expression() {
                            Some(expr) => expr_is_constant(expr),
                            None => false,
                        },
                    };
                    if !is_const {
                        self.record(
                            it.span,
                            "the \"integrity\" attribute set to a value that is not a constant number or flag",
                        );
                    }
                }
            }
        }
        walk::walk_call_expression(self, it);
    }

    fn visit_string_literal(&mut self, it: &StringLiteral<'a>) {
        if it.value.as_str().eq_ignore_ascii_case("integrity") {
            self.stray_literals.push((it.span.start, it.span.end));
        }
    }
}

pub fn integrity_use(text: &str) -> Option<IntegrityFinding> {
    if !contains_ascii_icase(text, "integrity") {
        return None;
    }

    let allocator = Allocator::default();
    let mut parsed = None;
    for (st, allow_ret) in [
        (SourceType::mjs(), false),
        (SourceType::default().with_script(true), true),
    ] {
        let ret = Parser::new(&allocator, text, st)
            .with_options(ParseOptions {
                allow_return_outside_function: allow_ret,
                preserve_parens: false,
                ..ParseOptions::default()
            })
            .parse();
        if !ret.panicked && !ret.diagnostics.has_errors() {
            parsed = Some(ret);
            break;
        }
    }
    let Some(ret) = parsed else {
        return Some(IntegrityFinding {
            line: 0,
            what: "code that does not parse mentions integrity".to_string(),
        });
    };

    let mapper = OffsetMapper::new(text);
    let mut visitor = IntegrityVisitor {
        src: text,
        mapper: &mapper,
        key_spans: HashSet::new(),
        call_first_arg_spans: HashSet::new(),
        best: None,
        stray_literals: Vec::new(),
    };
    visitor.visit_program(&ret.program);

    for (s, e) in visitor.stray_literals.clone() {
        if !visitor.key_spans.contains(&(s, e)) && !visitor.call_first_arg_spans.contains(&(s, e))
        {
            visitor.record(
                oxc_span::Span::new(s, e),
                "the name \"integrity\" held as a string",
            );
        }
    }

    visitor.best.map(|(_, f)| f)
}

// ============================================================================
// 5. Device Compatibility Checks (`device-checks.js` parity)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeviceFinding {
    pub id: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceIssueItem {
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    pub message: String,
    pub hint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceIssuesResponse {
    pub issues: Vec<DeviceIssueItem>,
    #[serde(rename = "minSafari")]
    pub min_safari: Option<f64>,
    #[serde(rename = "minSafariInfinite")]
    pub min_safari_infinite: bool,
}

fn strip_regex_escapes(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len());
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            let _ = chars.next();
        } else {
            out.push(c);
        }
    }
    out
}

fn has_regex_modifiers(stripped: &str) -> bool {
    // Matches /\(\?[ims]*-?[ims]+:/
    let b = stripped.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    while i + 3 < n {
        if b[i] == b'(' && b[i + 1] == b'?' {
            let mut j = i + 2;
            while j < n && matches!(b[j], b'i' | b'm' | b's') {
                j += 1;
            }
            if j < n && b[j] == b'-' {
                j += 1;
            }
            let mod_start = j;
            while j < n && matches!(b[j], b'i' | b'm' | b's') {
                j += 1;
            }
            let has_mod = j > mod_start || (j > i + 2 && b[i + 2] != b'-');
            if has_mod && j < n && b[j] == b':' {
                return true;
            }
        }
        i += 1;
    }
    false
}

struct SyntaxFindingVisitor<'m> {
    mapper: &'m OffsetMapper<'m>,
    findings: Vec<(&'static str, usize)>,
    seen: u8,
}

impl SyntaxFindingVisitor<'_> {
    fn mark(&mut self, bit: u8, id: &'static str, span: oxc_span::Span) {
        if (self.seen & bit) == 0 {
            self.seen |= bit;
            self.findings
                .push((id, self.mapper.line_at_byte(span.start as usize)));
        }
    }
}

impl<'a> Visit<'a> for SyntaxFindingVisitor<'_> {
    fn visit_reg_exp_literal(&mut self, it: &RegExpLiteral<'a>) {
        let stripped = strip_regex_escapes(it.regex.pattern.text.as_str());
        if stripped.contains("(?<=") || stripped.contains("(?<!") {
            self.mark(1 << 0, "regex-lookbehind", it.span);
        }
        if it.regex.flags.contains(RegExpFlags::V) {
            self.mark(1 << 1, "regex-v-flag", it.span);
        }
        if has_regex_modifiers(&stripped) {
            self.mark(1 << 2, "regex-modifiers", it.span);
        }
    }

    fn visit_static_block(&mut self, it: &StaticBlock<'a>) {
        self.mark(1 << 3, "class-static-block", it.span);
        walk::walk_static_block(self, it);
    }

    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        if it
            .with_clause
            .as_ref()
            .is_some_and(|w| !w.with_entries.is_empty())
        {
            self.mark(1 << 4, "import-attributes", it.span);
        }
        walk::walk_import_declaration(self, it);
    }

    fn visit_export_named_declaration(&mut self, it: &ExportNamedDeclaration<'a>) {
        if it
            .with_clause
            .as_ref()
            .is_some_and(|w| !w.with_entries.is_empty())
        {
            self.mark(1 << 4, "import-attributes", it.span);
        }
        walk::walk_export_named_declaration(self, it);
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        if it
            .with_clause
            .as_ref()
            .is_some_and(|w| !w.with_entries.is_empty())
        {
            self.mark(1 << 4, "import-attributes", it.span);
        }
        walk::walk_export_all_declaration(self, it);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        if it.options.is_some() {
            self.mark(1 << 4, "import-attributes", it.span);
        }
        walk::walk_import_expression(self, it);
    }

    fn visit_variable_declaration(&mut self, it: &VariableDeclaration<'a>) {
        if matches!(
            it.kind,
            VariableDeclarationKind::Using | VariableDeclarationKind::AwaitUsing
        ) {
            self.mark(1 << 5, "using-declaration", it.span);
        }
        walk::walk_variable_declaration(self, it);
    }
}

pub fn syntax_findings_from_program(
    program: &Program<'_>,
    mapper: &OffsetMapper<'_>,
) -> Vec<DeviceFinding> {
    let mut v = SyntaxFindingVisitor {
        mapper,
        findings: Vec::new(),
        seen: 0,
    };
    v.visit_program(program);
    v.findings
        .into_iter()
        .map(|(id, line)| DeviceFinding {
            id: id.to_string(),
            line,
        })
        .collect()
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn find_word(src: &[u8], word: &[u8]) -> Option<usize> {
    let finder = memchr::memmem::Finder::new(word);
    let mut pos = 0usize;
    while let Some(rel) = finder.find(&src[pos..]) {
        let idx = pos + rel;
        let before_ok = idx == 0 || !is_word_byte(src[idx - 1]);
        let after_ok = idx + word.len() >= src.len() || !is_word_byte(src[idx + word.len()]);
        if before_ok && after_ok {
            return Some(idx);
        }
        pos = idx + 1;
    }
    None
}

fn find_navigator_prop(src: &[u8], props: &[&[u8]]) -> Option<usize> {
    let finder = memchr::memmem::Finder::new(b"navigator");
    let mut pos = 0usize;
    while let Some(rel) = finder.find(&src[pos..]) {
        let idx = pos + rel;
        let before_ok = idx == 0 || !is_word_byte(src[idx - 1]);
        if before_ok {
            let mut p = idx + b"navigator".len();
            while p < src.len() && src[p].is_ascii_whitespace() {
                p += 1;
            }
            if p < src.len() && src[p] == b'.' {
                p += 1;
                while p < src.len() && src[p].is_ascii_whitespace() {
                    p += 1;
                }
                for prop in props {
                    if src[p..].starts_with(prop) {
                        let end = p + prop.len();
                        if end >= src.len() || !is_word_byte(src[end]) {
                            return Some(idx);
                        }
                    }
                }
            }
        }
        pos = idx + 1;
    }
    None
}

pub fn api_findings(src: &str, mapper: &OffsetMapper<'_>) -> Vec<DeviceFinding> {
    let b = src.as_bytes();
    let mut out = Vec::new();
    if let Some(idx) = find_word(b, b"requestMIDIAccess") {
        out.push(DeviceFinding {
            id: "web-midi".to_string(),
            line: mapper.line_at_byte(idx),
        });
    }
    let fs_hit = [
        find_word(b, b"showOpenFilePicker"),
        find_word(b, b"showSaveFilePicker"),
        find_word(b, b"showDirectoryPicker"),
    ]
    .into_iter()
    .flatten()
    .min();
    if let Some(idx) = fs_hit {
        out.push(DeviceFinding {
            id: "file-system-access".to_string(),
            line: mapper.line_at_byte(idx),
        });
    }
    if let Some(idx) = find_navigator_prop(b, &[b"usb", b"hid", b"serial"]) {
        out.push(DeviceFinding {
            id: "web-usb".to_string(),
            line: mapper.line_at_byte(idx),
        });
    }
    if let Some(idx) = find_navigator_prop(b, &[b"bluetooth"]) {
        out.push(DeviceFinding {
            id: "web-bluetooth".to_string(),
            line: mapper.line_at_byte(idx),
        });
    }
    out
}

fn syntax_meta(id: &str) -> Option<(f64, bool, &'static str)> {
    match id {
        "regex-lookbehind" => Some((
            16.4,
            false,
            "a regular expression with lookbehind ((?<=…) or (?<!…))",
        )),
        "class-static-block" => Some((16.4, false, "a class static initialization block (static { … })")),
        "regex-v-flag" => Some((17.0, false, "a regular expression with the v flag")),
        "import-attributes" => Some((
            17.2,
            false,
            "an import with attributes (import … with { type: … })",
        )),
        "regex-modifiers" => Some((26.0, false, "a regular expression with inline modifiers ((?i:…))")),
        "using-declaration" => Some((f64::INFINITY, true, "a using or await using declaration")),
        _ => None,
    }
}

fn api_label(id: &str) -> Option<&'static str> {
    match id {
        "web-midi" => Some("Web MIDI (navigator.requestMIDIAccess)"),
        "file-system-access" => Some("the File System Access pickers (showOpenFilePicker and the like)"),
        "web-usb" => Some("WebUSB, WebHID or Web Serial"),
        "web-bluetooth" => Some("Web Bluetooth"),
        _ => None,
    }
}

fn has_ext_ci(path: &str, exts: &[&str]) -> bool {
    let lower = path.to_ascii_lowercase();
    exts.iter().any(|e| lower.ends_with(e))
}

pub struct DeviceFileFindings<'a> {
    pub file: &'a str,
    pub syntax: &'a [DeviceFinding],
    pub apis: &'a [DeviceFinding],
    pub line_offset: usize,
}

pub fn build_device_issues(
    files: &[DeviceFileFindings<'_>],
    paths: &[String],
) -> DeviceIssuesResponse {
    let mut issues = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut min_safari: Option<f64> = None;
    let mut min_safari_infinite = false;

    for df in files {
        for f in df.syntax {
            let Some((safari, is_inf, label)) = syntax_meta(&f.id) else {
                continue;
            };
            if safari <= 15.4 || seen.contains(&f.id) {
                continue;
            }
            seen.insert(f.id.clone());
            if is_inf {
                min_safari_infinite = true;
                min_safari = None;
            } else if !min_safari_infinite {
                min_safari = Some(min_safari.unwrap_or(0.0).max(safari));
            }
            let safari_name = if is_inf {
                "any version of Safari (every browser on iPhone and iPad)".to_string()
            } else {
                format!("Safari and iOS before {safari}")
            };
            let hint = if is_inf {
                "Rewrite it without this syntax (try/finally instead of using).".to_string()
            } else {
                format!(
                    "Rewrite it with older syntax, or declare requirements.browsers.safari {} with the compatibility tool so players on older iPhones and iPads are told before they start.",
                    safari.ceil() as u32
                )
            };
            issues.push(DeviceIssueItem {
                file: df.file.to_string(),
                line: Some(f.line + df.line_offset),
                message: format!(
                    "iPhone and iPad: this file uses {label}, which {safari_name} cannot parse, so the whole file fails to load there."
                ),
                hint,
            });
        }
        for f in df.apis {
            let Some(label) = api_label(&f.id) else {
                continue;
            };
            if seen.contains(&f.id) {
                continue;
            }
            seen.insert(f.id.clone());
            issues.push(DeviceIssueItem {
                file: df.file.to_string(),
                line: Some(f.line + df.line_offset),
                message: format!(
                    "iPhone and iPad: the code uses {label}, which Safari does not have in any version."
                ),
                hint: "Fine if the game only uses it when it is there (check for it first) and plays without it. Otherwise the game cannot be played on iPhone and iPad.".to_string(),
            });
        }
    }

    let audio: Vec<&String> = paths
        .iter()
        .filter(|p| {
            has_ext_ci(
                p,
                &[
                    ".ogg", ".oga", ".opus", ".mp3", ".m4a", ".aac", ".wav", ".webm", ".flac",
                    ".caf",
                ],
            )
        })
        .collect();
    let ogg: Vec<&String> = audio
        .iter()
        .copied()
        .filter(|p| has_ext_ci(p, &[".ogg", ".oga", ".opus"]))
        .collect();
    if !ogg.is_empty() && ogg.len() == audio.len() {
        issues.push(DeviceIssueItem {
            file: ogg[0].clone(),
            line: None,
            message: format!(
                "iPhone and iPad: all {} sound file(s) are Ogg, which Safari plays only from iOS 18.4, so the game is silent on older iPhones and iPads.",
                ogg.len()
            ),
            hint: "Ship the sound as .mp3 or .m4a as well (or instead), and pick the format with new Audio().canPlayType().".to_string(),
        });
    }

    DeviceIssuesResponse {
        issues,
        min_safari: if min_safari_infinite { None } else { min_safari },
        min_safari_infinite,
    }
}

// ============================================================================
// 6. Check-Bundle (`POST /v1/m1b/check-bundle`)
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct CheckBundleFile {
    pub path: String,
    pub text: String,
    pub kind: String,
    #[serde(default, rename = "sourceType")]
    pub source_type: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CheckBundleRequest {
    #[serde(default)]
    pub origin: String,
    pub files: Vec<CheckBundleFile>,
    #[serde(default, rename = "allPaths")]
    pub all_paths: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct JsImportInfo {
    pub spec: String,
    pub line: usize,
    #[serde(rename = "isDynamic")]
    pub is_dynamic: bool,
    #[serde(rename = "isNodeBuiltin")]
    pub is_node_builtin: bool,
}

#[derive(Debug, Serialize)]
pub struct JsSyntaxError {
    pub line: usize,
    pub col: usize,
    pub message: String,
    pub frame: String,
    #[serde(rename = "hasImportExport")]
    pub has_import_export: bool,
}

#[derive(Debug, Serialize)]
pub struct CheckJsResult {
    pub path: String,
    #[serde(rename = "lineOffset")]
    pub line_offset: usize,
    pub parsed: bool,
    #[serde(rename = "isModule")]
    pub is_module: bool,
    #[serde(rename = "syntaxError")]
    pub syntax_error: Option<JsSyntaxError>,
    pub imports: Vec<JsImportInfo>,
    #[serde(rename = "syntaxFindings")]
    pub syntax_findings: Vec<DeviceFinding>,
    #[serde(rename = "apiFindings")]
    pub api_findings: Vec<DeviceFinding>,
    #[serde(rename = "hasDefaultExport")]
    pub has_default_export: bool,
    #[serde(rename = "integrityUse")]
    pub integrity_use: Option<IntegrityFinding>,
    #[serde(rename = "inlineMapFound")]
    pub inline_map_found: bool,
}

#[derive(Debug, Serialize)]
pub struct CheckHtmlPage {
    pub path: String,
    pub elements: Vec<HtmlElement>,
    #[serde(rename = "inlineMapFound")]
    pub inline_map_found: bool,
}

#[derive(Debug, Serialize)]
pub struct CheckBundleResponse {
    #[serde(rename = "htmlPages")]
    pub html_pages: Vec<CheckHtmlPage>,
    #[serde(rename = "jsResults")]
    pub js_results: Vec<CheckJsResult>,
    #[serde(rename = "deviceSummary")]
    pub device_summary: DeviceIssuesResponse,
}

fn is_node_builtin(spec: &str) -> bool {
    if spec.starts_with("node:") && spec.len() > 5 {
        return true;
    }
    matches!(
        spec,
        "fs" | "fs/promises"
            | "path"
            | "module"
            | "url"
            | "crypto"
            | "os"
            | "util"
            | "ws"
            | "worker_threads"
            | "child_process"
            | "perf_hooks"
            | "vm"
            | "stream"
            | "buffer"
            | "events"
            | "process"
            | "http"
            | "https"
            | "zlib"
            | "readline"
            | "tty"
            | "net"
    )
}

struct ImportCollector<'m> {
    mapper: &'m OffsetMapper<'m>,
    imports: Vec<JsImportInfo>,
}

impl<'a> Visit<'a> for ImportCollector<'_> {
    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        self.imports.push(JsImportInfo {
            spec: it.source.value.to_string(),
            line: self.mapper.line_at_byte(it.span.start as usize),
            is_dynamic: false,
            is_node_builtin: false,
        });
    }

    fn visit_export_named_declaration(&mut self, it: &ExportNamedDeclaration<'a>) {
        if let Some(src) = &it.source {
            self.imports.push(JsImportInfo {
                spec: src.value.to_string(),
                line: self.mapper.line_at_byte(it.span.start as usize),
                is_dynamic: false,
                is_node_builtin: false,
            });
        }
        walk::walk_export_named_declaration(self, it);
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        self.imports.push(JsImportInfo {
            spec: it.source.value.to_string(),
            line: self.mapper.line_at_byte(it.span.start as usize),
            is_dynamic: false,
            is_node_builtin: false,
        });
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        if let Expression::StringLiteral(s) = &it.source {
            let spec = s.value.to_string();
            let nb = is_node_builtin(&spec);
            self.imports.push(JsImportInfo {
                spec,
                line: self.mapper.line_at_byte(it.span.start as usize),
                is_dynamic: true,
                is_node_builtin: nb,
            });
        }
        walk::walk_import_expression(self, it);
    }
}

fn line_bounds(src: &str, target_line: usize) -> (usize, usize) {
    if target_line == 0 {
        return (0, 0);
    }
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut line = 1usize;
    let mut line_start = 0usize;
    let mut i = 0usize;
    while i < n {
        match bytes[i] {
            b'\r' => {
                if line == target_line {
                    return (line_start, i);
                }
                if i + 1 < n && bytes[i + 1] == b'\n' {
                    i += 2;
                } else {
                    i += 1;
                }
                line += 1;
                line_start = i;
            }
            b'\n' => {
                if line == target_line {
                    return (line_start, i);
                }
                i += 1;
                line += 1;
                line_start = i;
            }
            _ => {
                i += 1;
            }
        }
    }
    if line == target_line {
        (line_start, n)
    } else {
        (n, n)
    }
}

fn frame_of(src: &str, line: usize, col: usize) -> String {
    let (start_b, end_b) = line_bounds(src, line);
    let line_str = &src[start_b..end_b];
    let u16: Vec<u16> = line_str.encode_utf16().collect();
    let start = col.saturating_sub(60).min(u16.len());
    let end = (start + 140).min(u16.len());
    let slice = String::from_utf16_lossy(&u16[start..end]);
    let pad = " ".repeat(col.min(60));
    format!("{slice}\n{pad}^")
}

fn analyze_one_js(
    path: &str,
    src: &str,
    preferred_kind: &str,
    line_offset: usize,
) -> CheckJsResult {
    let mapper = OffsetMapper::new(src);
    let mut try_module = preferred_kind == "module";

    let allocator = Allocator::default();
    let ret = Parser::new(
        &allocator,
        src,
        if try_module {
            SourceType::mjs()
        } else {
            SourceType::default().with_script(true)
        },
    )
    .with_options(ParseOptions {
        allow_return_outside_function: !try_module,
        preserve_parens: false,
        ..ParseOptions::default()
    })
    .parse();

    // Match projects.ts fallback: if guess was "script" and module syntax is present, retry as module
    if !try_module && (ret.panicked || ret.diagnostics.has_errors()) {
        let alloc2 = Allocator::default();
        let ret_mod = Parser::new(&alloc2, src, SourceType::mjs())
            .with_options(ParseOptions {
                allow_return_outside_function: false,
                preserve_parens: false,
                ..ParseOptions::default()
            })
            .parse();
        if !ret_mod.panicked && !ret_mod.diagnostics.has_errors() {
            return finish_js_analysis(path, src, &mapper, &ret_mod, true, line_offset);
        }
    }

    if ret.panicked || ret.diagnostics.has_errors() {
        let diag = ret.diagnostics.errors().next().or_else(|| ret.diagnostics.first());
        let (line, col, msg) = if let Some(d) = diag {
            let off = (d
                .labels
                .iter()
                .next()
                .map(|l| l.offset())
                .unwrap_or(0) as usize)
                .min(src.len());
            let l = mapper.line_at_byte(off);
            let (line_start_byte, _) = line_bounds(src, l);
            let line_start_byte = line_start_byte.min(off);
            let c = mapper.byte_to_utf16(off) - mapper.byte_to_utf16(line_start_byte);
            (l, c, d.message.to_string())
        } else {
            (1, 0, "Syntax error".to_string())
        };
        let has_ie = contains_ascii_icase(src, "import") || contains_ascii_icase(src, "export");
        return CheckJsResult {
            path: path.to_string(),
            line_offset,
            parsed: false,
            is_module: try_module,
            syntax_error: Some(JsSyntaxError {
                line: line + line_offset,
                col,
                frame: frame_of(src, line, col),
                message: msg,
                has_import_export: has_ie,
            }),
            imports: Vec::new(),
            syntax_findings: Vec::new(),
            api_findings: Vec::new(),
            has_default_export: false,
            integrity_use: integrity_use(src),
            inline_map_found: clean_js_inline_maps(src).found,
        };
    }

    try_module = ret.program.body.iter().any(|s| {
        matches!(
            s,
            Statement::ImportDeclaration(_)
                | Statement::ExportNamedDeclaration(_)
                | Statement::ExportDefaultDeclaration(_)
                | Statement::ExportAllDeclaration(_)
        )
    }) || {
        let mut f = ImportMetaFinder(false);
        f.visit_program(&ret.program);
        f.0
    };

    finish_js_analysis(path, src, &mapper, &ret, try_module, line_offset)
}

fn finish_js_analysis(
    path: &str,
    src: &str,
    mapper: &OffsetMapper<'_>,
    ret: &oxc_parser::ParserReturn<'_>,
    is_mod: bool,
    line_offset: usize,
) -> CheckJsResult {
    let syntax_findings = syntax_findings_from_program(&ret.program, mapper);
    let api_f = api_findings(src, mapper);
    let mut imp_col = ImportCollector {
        mapper,
        imports: Vec::new(),
    };
    imp_col.visit_program(&ret.program);

    let has_default_export = ret
        .program
        .body
        .iter()
        .any(|s| matches!(s, Statement::ExportDefaultDeclaration(_)));

    let inline_map_found = if may_have_inline_map(src) {
        ret.program.comments.iter().any(|c| {
            let cs = c.content_span();
            is_map_comment_value(&src[cs.start as usize..cs.end as usize])
        })
    } else {
        false
    };

    CheckJsResult {
        path: path.to_string(),
        line_offset,
        parsed: true,
        is_module: is_mod,
        syntax_error: None,
        imports: imp_col.imports,
        syntax_findings,
        api_findings: api_f,
        has_default_export,
        integrity_use: integrity_use(src),
        inline_map_found,
    }
}

pub fn check_bundle(req: &CheckBundleRequest) -> CheckBundleResponse {
    let mut html_pages = Vec::new();
    let mut js_results = Vec::new();

    for f in &req.files {
        match f.kind.as_str() {
            "html" => {
                let els = scan_html(&f.text);
                let inline_map_found = clean_html(&f.text, &clean_js_inline_maps).found;
                for e in &els {
                    if !e.html || e.tag != "script" || e.attrs.contains_key("src") {
                        continue;
                    }
                    let sk = script_kind(&e.attrs);
                    if sk != "classic" && sk != "module" {
                        continue;
                    }
                    let body = e
                        .body
                        .as_ref()
                        .map(|b| b.text.as_str())
                        .or(e.open.as_deref())
                        .unwrap_or("");
                    if body.trim().is_empty() {
                        continue;
                    }
                    let body_line_offset = if let Some(b) = &e.body {
                        // Line offset = number of '\n' before b.start (matches `src.slice(0, e.body.start).split('\n').length - 1`)
                        let u16_prefix: Vec<u16> = f.text.encode_utf16().take(b.start).collect();
                        let s_prefix = String::from_utf16_lossy(&u16_prefix);
                        s_prefix.bytes().filter(|&c| c == b'\n').count()
                    } else {
                        e.line.saturating_sub(1)
                    };
                    js_results.push(analyze_one_js(&f.path, body, sk, body_line_offset));
                }
                html_pages.push(CheckHtmlPage {
                    path: f.path.clone(),
                    elements: els,
                    inline_map_found,
                });
            }
            "js" | "mjs" | "server_js" | "shared_js" => {
                let pref = f.source_type.as_deref().unwrap_or_else(|| {
                    if f.kind == "mjs"
                        || f.kind == "server_js"
                        || f.kind == "shared_js"
                        || f.text.trim_start().starts_with("import ")
                        || f.text.trim_start().starts_with("export ")
                    {
                        "module"
                    } else {
                        "script"
                    }
                });
                js_results.push(analyze_one_js(&f.path, &f.text, pref, 0));
            }
            _ => {}
        }
    }

    let client_findings: Vec<DeviceFileFindings<'_>> = js_results
        .iter()
        .filter(|r| {
            r.parsed
                && !r.path.starts_with("server/")
                && !r.path.starts_with("shared/")
        })
        .map(|r| DeviceFileFindings {
            file: &r.path,
            syntax: &r.syntax_findings,
            apis: &r.api_findings,
            line_offset: r.line_offset,
        })
        .collect();
    let device_summary = build_device_issues(&client_findings, &req.all_paths);

    CheckBundleResponse {
        html_pages,
        js_results,
        device_summary,
    }
}

// ============================================================================
// 7. Batch Minify & Clean (`POST /v1/m1b/minify-clean`)
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct MinifyCleanFile {
    pub path: String,
    pub text: String,
    pub kind: String,
    #[serde(default)]
    pub minify: bool,
    #[serde(default = "default_true", rename = "cleanInlineMap")]
    pub clean_inline_map: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct MinifyCleanRequest {
    pub files: Vec<MinifyCleanFile>,
}

#[derive(Debug, Serialize)]
pub struct MinifyCleanItem {
    pub path: String,
    pub text: Option<String>,
    pub changed: bool,
    pub minified: bool,
    #[serde(rename = "skippedReason", skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    #[serde(rename = "inlineMap")]
    pub inline_map: CleanMapResult,
}

#[derive(Debug, Serialize)]
pub struct MinifyCleanResponse {
    pub results: Vec<MinifyCleanItem>,
}

pub fn minify_clean(req: &MinifyCleanRequest) -> MinifyCleanResponse {
    let mut results = Vec::with_capacity(req.files.len());
    for f in &req.files {
        if f.minify && f.kind == "js" {
            if looks_minified(&f.text) {
                let inline_map = if f.clean_inline_map {
                    clean_js_inline_maps(&f.text)
                } else {
                    CleanMapResult {
                        found: false,
                        text: None,
                        left: Vec::new(),
                    }
                };
                let cleaned_only = inline_map
                    .found
                    .then(|| inline_map.text.as_ref().filter(|t| t.as_str() != f.text.as_str()).cloned())
                    .flatten();
                let changed = cleaned_only.is_some();
                results.push(MinifyCleanItem {
                    path: f.path.clone(),
                    text: cleaned_only,
                    changed,
                    minified: false,
                    skipped_reason: Some("already minified".to_string()),
                    inline_map,
                });
                continue;
            }
            if let Some(code) = minify_script(&f.text) {
                results.push(MinifyCleanItem {
                    path: f.path.clone(),
                    text: Some(code),
                    changed: true,
                    minified: true,
                    skipped_reason: None,
                    inline_map: CleanMapResult {
                        found: false,
                        text: None,
                        left: Vec::new(),
                    },
                });
            } else {
                let inline_map = if f.clean_inline_map {
                    clean_js_inline_maps(&f.text)
                } else {
                    CleanMapResult {
                        found: false,
                        text: None,
                        left: Vec::new(),
                    }
                };
                let cleaned_only = inline_map
                    .found
                    .then(|| inline_map.text.as_ref().filter(|t| t.as_str() != f.text.as_str()).cloned())
                    .flatten();
                let changed = cleaned_only.is_some();
                results.push(MinifyCleanItem {
                    path: f.path.clone(),
                    text: cleaned_only,
                    changed,
                    minified: false,
                    skipped_reason: Some("not smaller, or not parsed".to_string()),
                    inline_map,
                });
            }
        } else if f.clean_inline_map {
            let inline_map = clean_inline_maps(&f.text, &f.kind);
            let cleaned_only = inline_map
                .found
                .then(|| {
                    inline_map
                        .text
                        .as_ref()
                        .filter(|t| t.as_str() != f.text.as_str())
                        .cloned()
                })
                .flatten();
            let changed = cleaned_only.is_some();
            results.push(MinifyCleanItem {
                path: f.path.clone(),
                text: cleaned_only,
                changed,
                minified: false,
                skipped_reason: None,
                inline_map,
            });
        } else {
            results.push(MinifyCleanItem {
                path: f.path.clone(),
                text: None,
                changed: false,
                minified: false,
                skipped_reason: None,
                inline_map: CleanMapResult {
                    found: false,
                    text: None,
                    left: Vec::new(),
                },
            });
        }
    }
    MinifyCleanResponse { results }
}

// ============================================================================
// 8. Originality Tokenizer, Winnowing & Content Names (`fingerprint-bundle`)
// ============================================================================

const K_GRAM: usize = 12;
const W_WINDOW: usize = 24;
const MAX_PRINTS: usize = 6000;

fn fnv1a_js(s: &str) -> i32 {
    let mut h: u32 = 0x811c9dc5;
    for u in s.encode_utf16() {
        h ^= u as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h as i32
}

fn map_oxc_kind_to_acorn_token(kind: Kind) -> Option<&'static str> {
    let raw = match kind {
        Kind::Eof | Kind::Skip | Kind::HashbangComment | Kind::Undetermined | Kind::JSXText | Kind::At => {
            return None;
        }
        // Dropped by `DROP` in `src/originality.js`:
        Kind::Semicolon
        | Kind::Comma
        | Kind::LParen
        | Kind::RParen
        | Kind::LCurly
        | Kind::RCurly
        | Kind::LBrack
        | Kind::RBrack
        | Kind::Var
        | Kind::Const
        | Kind::Else
        | Kind::Colon
        | Kind::Void => return None,
        // `BRANCH` -> `'if'`
        Kind::If | Kind::Question | Kind::Amp2 | Kind::Pipe2 | Kind::Question2 => "if",
        // Booleans & numbers -> `'n'`
        Kind::True
        | Kind::False
        | Kind::Decimal
        | Kind::Float
        | Kind::Binary
        | Kind::Octal
        | Kind::Hex
        | Kind::PositiveExponential
        | Kind::NegativeExponential
        | Kind::DecimalBigInt
        | Kind::BinaryBigInt
        | Kind::OctalBigInt
        | Kind::HexBigInt => "n",
        // Strings & templates -> `'s'`
        Kind::Str
        | Kind::NoSubstitutionTemplate
        | Kind::TemplateHead
        | Kind::TemplateMiddle
        | Kind::TemplateTail => "s",
        // Regexp -> `'r'`
        Kind::RegExp => "r",
        Kind::PrivateIdentifier => "privateId",
        Kind::Dot => ".",
        Kind::QuestionDot => "?.",
        Kind::Arrow => "=>",
        Kind::Dot3 => "...",
        Kind::Eq => "=",
        Kind::PlusEq
        | Kind::MinusEq
        | Kind::StarEq
        | Kind::SlashEq
        | Kind::PercentEq
        | Kind::Star2Eq
        | Kind::ShiftLeftEq
        | Kind::ShiftRightEq
        | Kind::ShiftRight3Eq
        | Kind::AmpEq
        | Kind::PipeEq
        | Kind::CaretEq
        | Kind::Amp2Eq
        | Kind::Pipe2Eq
        | Kind::Question2Eq => "_=",
        Kind::Plus2 | Kind::Minus2 => "++/--",
        Kind::Bang | Kind::Tilde => "!/~",
        Kind::Pipe => "|",
        Kind::Caret => "^",
        Kind::Amp => "&",
        Kind::Eq2 | Kind::Neq | Kind::Eq3 | Kind::Neq2 => "==/!=/===/!==",
        Kind::LAngle | Kind::RAngle | Kind::LtEq | Kind::GtEq => "</>/<=/>=",
        Kind::ShiftLeft | Kind::ShiftRight | Kind::ShiftRight3 => "<</>>/>>>",
        Kind::Plus | Kind::Minus => "+/-",
        Kind::Percent => "%",
        Kind::Star => "*",
        Kind::Slash => "/",
        Kind::Star2 => "**",
        // Keywords present in `acorn.tokTypes` (excluding dropped var/const/else/void and folded if/true/false):
        Kind::Break => "break",
        Kind::Case => "case",
        Kind::Catch => "catch",
        Kind::Continue => "continue",
        Kind::Debugger => "debugger",
        Kind::Default => "default",
        Kind::Do => "do",
        Kind::Finally => "finally",
        Kind::For => "for",
        Kind::Function => "function",
        Kind::Return => "return",
        Kind::Switch => "switch",
        Kind::Throw => "throw",
        Kind::Try => "try",
        Kind::While => "while",
        Kind::With => "with",
        Kind::New => "new",
        Kind::This => "this",
        Kind::Super => "super",
        Kind::Class => "class",
        Kind::Extends => "extends",
        Kind::Export => "export",
        Kind::Import => "import",
        Kind::Null => "null",
        Kind::In => "in",
        Kind::Instanceof => "instanceof",
        Kind::Typeof => "typeof",
        Kind::Delete => "delete",
        // Everything else (`Ident`, `Let`, `Await`, `Yield`, `Static`, contextual/TS keywords) is `'name'` -> `'v'` in acorn:
        _ => "v",
    };
    Some(raw)
}

fn push_fallback_token(tok: &str, out: &mut Vec<String>) {
    if matches!(
        tok,
        ";" | ","
            | "("
            | ")"
            | "{"
            | "}"
            | "["
            | "]"
            | "var"
            | "let"
            | "const"
            | "else"
            | ":"
            | "!"
            | "void"
            | "`"
            | "${"
    ) {
        return;
    }
    if matches!(tok, "if" | "?" | "&&" | "||" | "??") {
        out.push("if".to_string());
    } else if tok == "true" || tok == "false" {
        out.push("n".to_string());
    } else {
        out.push(tok.to_string());
    }
}

fn fallback_tokens(src: &str) -> Vec<String> {
    const KW: &[&str] = &[
        "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
        "do", "else", "export", "extends", "finally", "for", "function", "if", "import", "in",
        "instanceof", "let", "new", "return", "super", "switch", "this", "throw", "try", "typeof",
        "var", "void", "while", "with", "yield", "async", "await", "of",
    ];
    let mut out = Vec::new();
    let b = src.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    while i < n {
        let ch = src[i..].chars().next().unwrap();
        if ch.is_whitespace() {
            i += ch.len_utf8();
            continue;
        }
        if b[i].is_ascii_alphabetic() || b[i] == b'_' || b[i] == b'$' {
            let start = i;
            i += 1;
            while i < n && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'$') {
                i += 1;
            }
            let word = &src[start..i];
            if KW.contains(&word) {
                push_fallback_token(word, &mut out);
            } else {
                push_fallback_token("v", &mut out);
            }
            continue;
        }
        if b[i].is_ascii_digit() {
            i += 1;
            while i < n && b[i].is_ascii_digit() {
                i += 1;
            }
            if i + 1 < n && b[i] == b'.' && b[i + 1].is_ascii_digit() {
                i += 1;
                while i < n && b[i].is_ascii_digit() {
                    i += 1;
                }
            }
            push_fallback_token("n", &mut out);
            continue;
        }
        if i + 1 < n && matches!(&b[i..i + 2], b"&&" | b"||" | b"??") {
            push_fallback_token(&src[i..i + 2], &mut out);
            i += 2;
            continue;
        }
        let s = &src[i..i + ch.len_utf8()];
        if !ch.is_ascii_alphanumeric() && ch != '_' {
            push_fallback_token(s, &mut out);
        }
        i += ch.len_utf8();
    }
    out
}

fn lex_js_like_acorn(src: &str) -> Option<Vec<String>> {
    let b = src.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    if b.starts_with(b"#!") {
        while i < n && b[i] != b'\n' && b[i] != b'\r' {
            i += 1;
        }
    }

    let mut out = Vec::new();
    let mut expr_allowed = true;
    let mut brace_stack: Vec<bool> = Vec::new(); // true = inside `${...}` template interpolation

    let push_kw = |w: &str, out: &mut Vec<String>, expr_allowed: &mut bool| {
        match w {
            "var" | "const" | "else" | "void" | "case" | "default" | "do" | "finally"
            | "return" | "throw" | "try" | "with" | "new" | "extends" | "export" | "import"
            | "in" | "instanceof" | "typeof" | "delete" => {
                if !matches!(w, "var" | "const" | "else" | "void") {
                    out.push(w.to_string());
                }
                *expr_allowed = true;
            }
            "if" => {
                out.push("if".to_string());
                *expr_allowed = true;
            }
            "true" | "false" => {
                out.push("n".to_string());
                *expr_allowed = false;
            }
            "break" | "catch" | "continue" | "debugger" | "for" | "function" | "switch"
            | "while" | "this" | "super" | "class" | "null" => {
                out.push(w.to_string());
                *expr_allowed = false;
            }
            _ => {
                out.push("v".to_string());
                *expr_allowed = false;
            }
        }
    };

    while i < n {
        let c = b[i];
        if c == b' ' || c == b'\t' || c == b'\n' || c == b'\r' || c == 0x0B || c == 0x0C {
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < n && b[i + 1] == b'/' {
            i += 2;
            while i < n && b[i] != b'\n' && b[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < n && b[i + 1] == b'*' {
            let rel = memchr::memmem::find(&b[i + 2..], b"*/")?;
            i = i + 2 + rel + 2;
            continue;
        }
        // String literal
        if c == b'"' || c == b'\'' {
            let q = c;
            i += 1;
            while i < n && b[i] != q {
                if b[i] == b'\n' || b[i] == b'\r' {
                    return None;
                }
                if b[i] == b'\\' {
                    i += 1;
                    if i >= n {
                        return None;
                    }
                    if b[i] == b'\r' && i + 1 < n && b[i + 1] == b'\n' {
                        i += 2;
                    } else {
                        let ch_len = src[i..].chars().next()?.len_utf8();
                        i += ch_len;
                    }
                } else {
                    let ch_len = src[i..].chars().next()?.len_utf8();
                    i += ch_len;
                }
            }
            if i >= n {
                return None;
            }
            i += 1;
            out.push("s".to_string());
            expr_allowed = false;
            continue;
        }
        // Template literal
        if c == b'`' {
            i += 1;
            loop {
                while i < n && b[i] != b'`' && !(b[i] == b'$' && i + 1 < n && b[i + 1] == b'{') {
                    if b[i] == b'\\' {
                        i += 1;
                        if i >= n {
                            return None;
                        }
                    }
                    let ch_len = src[i..].chars().next()?.len_utf8();
                    i += ch_len;
                }
                if i >= n {
                    return None;
                }
                out.push("s".to_string());
                if b[i] == b'`' {
                    i += 1;
                    expr_allowed = false;
                    break;
                }
                // `${`
                i += 2;
                brace_stack.push(true);
                expr_allowed = true;
                break;
            }
            continue;
        }
        // Number literal
        if c.is_ascii_digit() || (c == b'.' && i + 1 < n && b[i + 1].is_ascii_digit()) {
            if c == b'0' && i + 1 < n && matches!(b[i + 1], b'x' | b'X' | b'b' | b'B' | b'o' | b'O')
            {
                i += 2;
                while i < n && (b[i].is_ascii_hexdigit() || b[i] == b'_') {
                    i += 1;
                }
            } else {
                while i < n && (b[i].is_ascii_digit() || b[i] == b'_') {
                    i += 1;
                }
                if i < n && b[i] == b'.' {
                    i += 1;
                    while i < n && (b[i].is_ascii_digit() || b[i] == b'_') {
                        i += 1;
                    }
                }
                if i < n && (b[i] == b'e' || b[i] == b'E') {
                    i += 1;
                    if i < n && (b[i] == b'+' || b[i] == b'-') {
                        i += 1;
                    }
                    while i < n && (b[i].is_ascii_digit() || b[i] == b'_') {
                        i += 1;
                    }
                }
            }
            if i < n && b[i] == b'n' {
                i += 1;
            }
            out.push("n".to_string());
            expr_allowed = false;
            continue;
        }
        // Private id `#foo`
        if c == b'#' {
            i += 1;
            if i >= n || !(b[i].is_ascii_alphabetic() || b[i] == b'_' || b[i] == b'$') {
                return None;
            }
            while i < n && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'$') {
                i += 1;
            }
            out.push("privateId".to_string());
            expr_allowed = false;
            continue;
        }
        // Identifier / keyword
        if c.is_ascii_alphabetic() || c == b'_' || c == b'$' || c >= 0x80 {
            let start = i;
            let ch = src[i..].chars().next()?;
            if !(ch.is_alphabetic() || ch == '_' || ch == '$') {
                return None;
            }
            i += ch.len_utf8();
            while i < n {
                let nc = src[i..].chars().next()?;
                if nc.is_alphanumeric() || nc == '_' || nc == '$' {
                    i += nc.len_utf8();
                } else {
                    break;
                }
            }
            push_kw(&src[start..i], &mut out, &mut expr_allowed);
            continue;
        }
        // Regexp or slash
        if c == b'/' {
            if expr_allowed {
                i += 1;
                let mut in_class = false;
                while i < n {
                    if b[i] == b'\n' || b[i] == b'\r' {
                        return None;
                    }
                    if b[i] == b'\\' {
                        i += 1;
                        if i >= n {
                            return None;
                        }
                        let ch_len = src[i..].chars().next()?.len_utf8();
                        i += ch_len;
                        continue;
                    }
                    if b[i] == b'[' {
                        in_class = true;
                    } else if b[i] == b']' {
                        in_class = false;
                    } else if b[i] == b'/' && !in_class {
                        i += 1;
                        break;
                    }
                    let ch_len = src[i..].chars().next()?.len_utf8();
                    i += ch_len;
                }
                while i < n && b[i].is_ascii_alphabetic() {
                    i += 1;
                }
                out.push("r".to_string());
                expr_allowed = false;
                continue;
            }
            if i + 1 < n && b[i + 1] == b'=' {
                i += 2;
                out.push("_=".to_string());
                expr_allowed = true;
                continue;
            }
            i += 1;
            out.push("/".to_string());
            expr_allowed = true;
            continue;
        }

        // Punctuators
        match c {
            b';' | b',' | b'(' | b'[' | b':' => {
                i += 1;
                expr_allowed = true;
            }
            b')' | b']' => {
                i += 1;
                expr_allowed = false;
            }
            b'{' => {
                i += 1;
                brace_stack.push(false);
                expr_allowed = true;
            }
            b'}' => {
                i += 1;
                let was_tpl = brace_stack.pop().unwrap_or(false);
                if was_tpl {
                    // Continue scanning template tail/middle
                    loop {
                        while i < n
                            && b[i] != b'`'
                            && !(b[i] == b'$' && i + 1 < n && b[i + 1] == b'{')
                        {
                            if b[i] == b'\\' {
                                i += 1;
                                if i >= n {
                                    return None;
                                }
                            }
                            let ch_len = src[i..].chars().next()?.len_utf8();
                            i += ch_len;
                        }
                        if i >= n {
                            return None;
                        }
                        out.push("s".to_string());
                        if b[i] == b'`' {
                            i += 1;
                            expr_allowed = false;
                            break;
                        }
                        i += 2;
                        brace_stack.push(true);
                        expr_allowed = true;
                        break;
                    }
                } else {
                    expr_allowed = true;
                }
            }
            b'.' => {
                if i + 2 < n && &b[i..i + 3] == b"..." {
                    i += 3;
                    out.push("...".to_string());
                    expr_allowed = true;
                } else {
                    i += 1;
                    out.push(".".to_string());
                    expr_allowed = false;
                }
            }
            b'?' => {
                if i + 2 < n && &b[i..i + 3] == b"??=" {
                    i += 3;
                    out.push("_=".to_string());
                } else if i + 1 < n && b[i + 1] == b'?' {
                    i += 2;
                    out.push("if".to_string());
                } else if i + 1 < n && b[i + 1] == b'.' && !(i + 2 < n && b[i + 2].is_ascii_digit()) {
                    i += 2;
                    out.push("?.".to_string());
                } else {
                    i += 1;
                    out.push("if".to_string());
                }
                expr_allowed = true;
            }
            b'=' => {
                if i + 2 < n && &b[i..i + 3] == b"===" {
                    i += 3;
                    out.push("==/!=/===/!==".to_string());
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("==/!=/===/!==".to_string());
                } else if i + 1 < n && b[i + 1] == b'>' {
                    i += 2;
                    out.push("=>".to_string());
                } else {
                    i += 1;
                    out.push("=".to_string());
                }
                expr_allowed = true;
            }
            b'!' => {
                if i + 2 < n && &b[i..i + 3] == b"!==" {
                    i += 3;
                    out.push("==/!=/===/!==".to_string());
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("==/!=/===/!==".to_string());
                } else {
                    i += 1;
                    out.push("!/~".to_string());
                }
                expr_allowed = true;
            }
            b'~' => {
                i += 1;
                out.push("!/~".to_string());
                expr_allowed = true;
            }
            b'+' | b'-' => {
                if i + 1 < n && b[i + 1] == c {
                    i += 2;
                    out.push("++/--".to_string());
                    expr_allowed = false;
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("_=".to_string());
                    expr_allowed = true;
                } else {
                    i += 1;
                    out.push("+/-".to_string());
                    expr_allowed = true;
                }
            }
            b'*' => {
                if i + 2 < n && &b[i..i + 3] == b"**=" {
                    i += 3;
                    out.push("_=".to_string());
                } else if i + 1 < n && b[i + 1] == b'*' {
                    i += 2;
                    out.push("**".to_string());
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("_=".to_string());
                } else {
                    i += 1;
                    out.push("*".to_string());
                }
                expr_allowed = true;
            }
            b'%' => {
                if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("_=".to_string());
                } else {
                    i += 1;
                    out.push("%".to_string());
                }
                expr_allowed = true;
            }
            b'&' => {
                if i + 2 < n && &b[i..i + 3] == b"&&=" {
                    i += 3;
                    out.push("_=".to_string());
                } else if i + 1 < n && b[i + 1] == b'&' {
                    i += 2;
                    out.push("if".to_string());
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("_=".to_string());
                } else {
                    i += 1;
                    out.push("&".to_string());
                }
                expr_allowed = true;
            }
            b'|' => {
                if i + 2 < n && &b[i..i + 3] == b"||=" {
                    i += 3;
                    out.push("_=".to_string());
                } else if i + 1 < n && b[i + 1] == b'|' {
                    i += 2;
                    out.push("if".to_string());
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("_=".to_string());
                } else {
                    i += 1;
                    out.push("|".to_string());
                }
                expr_allowed = true;
            }
            b'^' => {
                if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("_=".to_string());
                } else {
                    i += 1;
                    out.push("^".to_string());
                }
                expr_allowed = true;
            }
            b'<' => {
                if i + 2 < n && &b[i..i + 3] == b"<<=" {
                    i += 3;
                    out.push("_=".to_string());
                } else if i + 1 < n && b[i + 1] == b'<' {
                    i += 2;
                    out.push("<</>>/>>>".to_string());
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("</>/<=/>=".to_string());
                } else {
                    i += 1;
                    out.push("</>/<=/>=".to_string());
                }
                expr_allowed = true;
            }
            b'>' => {
                if i + 3 < n && &b[i..i + 4] == b">>>=" {
                    i += 4;
                    out.push("_=".to_string());
                } else if i + 2 < n && &b[i..i + 3] == b">>>" {
                    i += 3;
                    out.push("<</>>/>>>".to_string());
                } else if i + 2 < n && &b[i..i + 3] == b">>=" {
                    i += 3;
                    out.push("_=".to_string());
                } else if i + 1 < n && b[i + 1] == b'>' {
                    i += 2;
                    out.push("<</>>/>>>".to_string());
                } else if i + 1 < n && b[i + 1] == b'=' {
                    i += 2;
                    out.push("</>/<=/>=".to_string());
                } else {
                    i += 1;
                    out.push("</>/<=/>=".to_string());
                }
                expr_allowed = true;
            }
            _ => return None,
        }
    }
    Some(out)
}

pub fn tokens_owned(src: &str) -> Vec<String> {
    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, src, SourceType::mjs())
        .with_options(ParseOptions {
            allow_return_outside_function: true,
            preserve_parens: false,
            ..ParseOptions::default()
        })
        .with_config(TokensParserConfig)
        .parse();

    let has_lexical_err = ret.tokens.iter().any(|t| t.kind() == Kind::Undetermined);
    if !has_lexical_err && !ret.panicked {
        let mut out = Vec::with_capacity(ret.tokens.len());
        for t in &ret.tokens {
            if let Some(lbl) = map_oxc_kind_to_acorn_token(t.kind()) {
                out.push(lbl.to_string());
            }
        }
        return out;
    }
    if let Some(lexed) = lex_js_like_acorn(src) {
        return lexed;
    }
    fallback_tokens(src)
}

pub fn fingerprints(src: &str) -> Vec<i32> {
    let tk = tokens_owned(src);
    if tk.len() < K_GRAM {
        return Vec::new();
    }
    let mut hashes = Vec::with_capacity(tk.len() - K_GRAM + 1);
    for i in 0..=tk.len() - K_GRAM {
        let joined = tk[i..i + K_GRAM].join(" ");
        hashes.push(fnv1a_js(&joined));
    }
    let mut out = HashSet::new();
    if hashes.len() <= W_WINDOW {
        if let Some(&min_h) = hashes.iter().min() {
            out.insert(min_h);
        }
    } else {
        for i in 0..=hashes.len() - W_WINDOW {
            let mut m = hashes[i];
            for &h in &hashes[i + 1..i + W_WINDOW] {
                if h <= m {
                    m = h;
                }
            }
            out.insert(m);
        }
    }
    let mut v: Vec<i32> = out.into_iter().collect();
    v.sort_unstable();
    v
}

pub fn inline_scripts_for_originality(html: &str) -> Vec<String> {
    // Matches `inlineScripts` in `src/originality.js`:
    // `/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi`
    // Note: uses scan_html or exact same tag matching (using regex-free ASCII scanner)
    let mut out = Vec::new();
    let b = html.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    while i < n {
        let Some(rel) = memchr::memchr(b'<', &b[i..]) else {
            break;
        };
        let lt = i + rel;
        if lt + 7 <= n
            && b[lt + 1..lt + 7].eq_ignore_ascii_case(b"script")
            && (lt + 7 == n || b[lt + 7].is_ascii_whitespace() || b[lt + 7] == b'>')
        {
            let Some(gt_rel) = memchr::memchr(b'>', &b[lt + 7..]) else {
                break;
            };
            let gt = lt + 7 + gt_rel;
            let open_tag = &html[lt + 7..gt];
            // Check `(?![^>]*\bsrc=)`
            let has_src = has_attr_src_eq(open_tag);
            // Find `</script>`
            let body_start = gt + 1;
            let mut search = body_start;
            let mut close_start = None;
            let mut close_end = None;
            while let Some(crel) = memchr::memchr(b'<', &b[search..]) {
                let cpos = search + crel;
                if cpos + 9 <= n && b[cpos + 1..cpos + 8].eq_ignore_ascii_case(b"/script") && b[cpos + 8] == b'>' {
                    close_start = Some(cpos);
                    close_end = Some(cpos + 9);
                    break;
                }
                search = cpos + 1;
            }
            if let (Some(cs), Some(ce)) = (close_start, close_end) {
                if !has_src {
                    let body = &html[body_start..cs];
                    let trimmed = body.trim();
                    if !trimmed.is_empty() && !is_imports_json_start(trimmed) {
                        out.push(body.to_string());
                    }
                }
                i = ce;
                continue;
            } else {
                break;
            }
        }
        i = lt + 1;
    }
    out
}

fn has_attr_src_eq(open_tag: &str) -> bool {
    let b = open_tag.as_bytes();
    // Case-insensitive search for `\bsrc=`
    for i in 0..b.len().saturating_sub(3) {
        if b[i..i + 4].eq_ignore_ascii_case(b"src=")
            && (i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_'))
        {
            return true;
        }
    }
    false
}

fn is_imports_json_start(trimmed: &str) -> bool {
    let Some(rest) = trimmed.strip_prefix('{') else {
        return false;
    };
    rest.trim_start().starts_with("\"imports\"")
}

pub fn norm_text(s: &str) -> String {
    let nfkd: String = s
        .nfkd()
        .filter(|&c| !is_combining_mark(c))
        .collect::<String>()
        .to_lowercase();
    let mut spaced = String::with_capacity(nfkd.len());
    let mut prev_space = true;
    for ch in nfkd.chars() {
        if ch.is_alphabetic() || ch.is_numeric() {
            spaced.push(ch);
            prev_space = false;
        } else if !prev_space {
            spaced.push(' ');
            prev_space = true;
        }
    }
    let trimmed = spaced.trim();
    trimmed.strip_prefix("the ").unwrap_or(trimmed).to_string()
}

fn is_combining_mark(c: char) -> bool {
    let u = c as u32;
    (0x0300..=0x036F).contains(&u)
        || (0x1AB0..=0x1AFF).contains(&u)
        || (0x1DC0..=0x1DFF).contains(&u)
        || (0x20D0..=0x20FF).contains(&u)
        || (0xFE20..=0xFE2F).contains(&u)
}

fn is_title_name(s: &str) -> bool {
    // Matches `/^[\p{Lu}][\p{Ll}'’-]+(?: (?:of|the|de|la|le|von|and|[\p{Lu}][\p{Ll}'’-]+)){0,3}$/u`
    let mut words = s.split(' ');
    let Some(first) = words.next() else {
        return false;
    };
    if !is_cap_word(first) {
        return false;
    }
    let mut count = 1usize;
    for w in words {
        count += 1;
        if count > 4 {
            return false;
        }
        if matches!(w, "of" | "the" | "de" | "la" | "le" | "von" | "and") {
            continue;
        }
        if !is_cap_word(w) {
            return false;
        }
    }
    true
}

fn is_cap_word(w: &str) -> bool {
    let mut chars = w.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_uppercase() {
        return false;
    }
    let mut has_tail = false;
    for c in chars {
        has_tail = true;
        if !(c.is_lowercase() || c == '\'' || c == '’' || c == '-') {
            return false;
        }
    }
    has_tail
}

fn is_ui_word(w: &str) -> bool {
    matches!(
        w,
        "play"
            | "start"
            | "new"
            | "game"
            | "continue"
            | "resume"
            | "restart"
            | "retry"
            | "pause"
            | "paused"
            | "menu"
            | "main"
            | "options"
            | "settings"
            | "sound"
            | "music"
            | "volume"
            | "back"
            | "next"
            | "ok"
            | "cancel"
            | "close"
            | "quit"
            | "exit"
            | "yes"
            | "no"
            | "done"
            | "loading"
            | "score"
            | "best"
            | "high"
            | "level"
            | "stage"
            | "wave"
            | "round"
            | "turn"
            | "end"
            | "victory"
            | "defeat"
            | "over"
            | "you"
            | "win"
            | "lose"
            | "try"
            | "again"
            | "select"
            | "confirm"
            | "save"
            | "load"
            | "delete"
            | "reset"
            | "help"
            | "how"
            | "to"
            | "controls"
            | "credits"
            | "language"
            | "full"
            | "screen"
            | "fullscreen"
            | "on"
            | "off"
            | "easy"
            | "normal"
            | "hard"
            | "tutorial"
            | "skip"
            | "shop"
            | "store"
            | "buy"
            | "sell"
            | "gold"
            | "coins"
            | "health"
            | "hp"
            | "energy"
            | "mana"
            | "xp"
            | "attack"
            | "defend"
            | "block"
            | "run"
            | "map"
            | "deck"
            | "hand"
            | "draw"
            | "discard"
            | "reward"
            | "rewards"
            | "rest"
            | "boss"
            | "elite"
            | "enemy"
            | "player"
            | "hero"
            | "heroes"
            | "cards"
            | "card"
            | "records"
            | "locked"
            | "unlocked"
            | "blocked"
            | "enter"
            | "escape"
            | "space"
            | "tab"
            | "shift"
            | "control"
            | "alt"
            | "meta"
            | "backspace"
            | "arrowup"
            | "arrowdown"
            | "arrowleft"
            | "arrowright"
            | "home"
            | "page"
            | "up"
            | "down"
            | "insert"
    )
}

struct StringCollector(Vec<String>);
impl<'a> Visit<'a> for StringCollector {
    fn visit_string_literal(&mut self, it: &StringLiteral<'a>) {
        self.0.push(it.value.to_string());
    }
    fn visit_template_element(&mut self, it: &TemplateElement<'a>) {
        if let Some(cooked) = &it.value.cooked {
            self.0.push(cooked.to_string());
        } else {
            self.0.push(it.value.raw.to_string());
        }
    }
}

fn extract_strings_from_js(src: &str) -> Vec<String> {
    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, src, SourceType::mjs())
        .with_options(ParseOptions {
            allow_return_outside_function: true,
            preserve_parens: false,
            ..ParseOptions::default()
        })
        .parse();

    if !ret.panicked {
        let mut sc = StringCollector(Vec::new());
        sc.visit_program(&ret.program);
        return sc.0;
    }

    // Fallback regex-free quote scanner: `(["'`])([^"'`\n\\]{4,40})\1`
    let mut out = Vec::new();
    let b = src.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        let q = b[i];
        if q == b'"' || q == b'\'' || q == b'`' {
            let start = i + 1;
            let mut j = start;
            let mut ok = true;
            while j < b.len() && b[j] != q {
                if b[j] == b'\n' || b[j] == b'\\' {
                    ok = false;
                    break;
                }
                j += 1;
            }
            if ok && j < b.len() && b[j] == q {
                let inner = &src[start..j];
                let u16_len = inner.encode_utf16().count();
                if (4..=40).contains(&u16_len) {
                    out.push(inner.to_string());
                }
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

#[derive(Debug, Deserialize)]
pub struct TextEntry {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Deserialize)]
pub struct FingerprintBundleRequest {
    pub texts: Vec<TextEntry>,
    #[serde(default, rename = "baselinePrints")]
    pub baseline_prints: Vec<i32>,
    #[serde(default, rename = "baselineNames")]
    pub baseline_names: Vec<String>,
    #[serde(default = "default_true", rename = "computeNames")]
    pub compute_names: bool,
}

#[derive(Debug, Serialize)]
pub struct FingerprintBundleResponse {
    pub prints: Vec<i32>,
    #[serde(rename = "distinctFiles")]
    pub distinct_files: Vec<String>,
    pub names: Vec<String>,
}

fn is_html_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

pub fn fingerprint_bundle(req: &FingerprintBundleRequest) -> FingerprintBundleResponse {
    let base_prints: HashSet<i32> = req.baseline_prints.iter().copied().collect();
    let base_names: HashSet<String> = req.baseline_names.iter().cloned().collect();

    let mut all_prints: HashSet<i32> = HashSet::new();
    let mut distinct_files = Vec::new();
    let mut names_set: HashSet<String> = HashSet::new();

    for entry in &req.texts {
        let parts: Vec<String> = if is_html_path(&entry.path) {
            inline_scripts_for_originality(&entry.text)
        } else {
            vec![entry.text.clone()]
        };

        let mut file_all = 0usize;
        let mut file_own = 0usize;
        for p in &parts {
            for h in fingerprints(p) {
                file_all += 1;
                if !base_prints.contains(&h) {
                    file_own += 1;
                    all_prints.insert(h);
                }
            }
            if req.compute_names {
                for raw_s in extract_strings_from_js(p) {
                    let s = raw_s.trim();
                    let u16_len = s.encode_utf16().count();
                    if !(4..=40).contains(&u16_len) || !is_title_name(s) {
                        continue;
                    }
                    let n = norm_text(s);
                    if n.encode_utf16().count() < 4
                        || n.split(' ').all(is_ui_word)
                        || base_names.contains(&n)
                    {
                        continue;
                    }
                    names_set.insert(n);
                }
            }
        }
        if file_own >= 10 && file_own * 2 >= file_all {
            distinct_files.push(entry.path.clone());
        }
    }

    let mut prints: Vec<i32> = all_prints.into_iter().collect();
    prints.sort_unstable();
    prints.truncate(MAX_PRINTS);

    let mut names: Vec<String> = names_set.into_iter().collect();
    names.sort();
    names.truncate(2000);

    FingerprintBundleResponse {
        prints,
        distinct_files,
        names,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minify_preserves_module_and_classic_contracts() {
        let mod_src = "/*! License MIT */\nimport { a } from './x.js';\n// comment\nexport function myEnemy(kind) { const hitPoints = kind ? 10 : 20; return { kind, hitPoints, n: myEnemy.name }; }\n";
        assert!(is_module(mod_src));
        let out = minify_script(mod_src).unwrap();
        assert!(out.len() < mod_src.len());
        assert!(out.contains("License MIT"));
        assert!(out.contains("./x.js"));
        assert!(out.contains("myEnemy"));
        assert!(!out.contains("comment"));

        let classic = "var highScore = 0;\nfunction startGame(level) { var enemiesLeft = level * 3; return enemiesLeft + highScore; }\nwindow.go = startGame;\n";
        assert!(!is_module(classic));
        let cout = minify_script(classic).unwrap();
        assert!(cout.contains("startGame"));
        assert!(cout.contains("highScore"));
    }

    #[test]
    fn minify_keeps_dynamic_import_specifiers_quoted_without_touching_string_raw() {
        let src = "import { a } from './x.js';\n// strip me\nconst loadBoss = () => import('./late/boss.js');\nconst loadQuoted = () => import('a\"b');\nconst loadInterpolated = (n) => import(`./dir/${n}.js`);\nconst raw = String.raw`first line\n//# sourceMappingURL=data:application/json;base64,e30=\nlast line`;\nexport { loadBoss, loadQuoted, loadInterpolated, raw, a };\n";
        let out = minify_script(src).unwrap();
        assert!(
            out.contains("import(\"./late/boss.js\")") || out.contains("import('./late/boss.js')"),
            "expected quoted dynamic import in: {out}"
        );
        assert!(
            out.contains("import('a\"b')") || out.contains("import(\"a\\\"b\")"),
            "expected quoted dynamic import with quote escape in: {out}"
        );
        assert!(out.contains("import(`./dir/${"));
        assert!(out.contains("String.raw`first line\n//# sourceMappingURL=data:application/json;base64,e30=\nlast line`"));
    }

    #[test]
    fn clean_js_inline_maps_preserves_tokens_and_strings() {
        let s = "const t = `line\n//# sourceMappingURL=data:not-a-map\n`;\nvar a = 1/*# sourceMappingURL=data:x */+2;\n//# sourceMappingURL=data:e30=\n";
        let r = clean_js_inline_maps(s);
        assert!(r.found);
        let cleaned = r.text.unwrap();
        assert!(cleaned.contains("//# sourceMappingURL=data:not-a-map"));
        assert!(cleaned.contains("var a = 1 +2;"));
        assert!(!cleaned.ends_with("data:e30=\n"));
    }

    #[test]
    fn integrity_use_matches_js_rules() {
        assert!(integrity_use("const integrity = 'sha384-x'; fetch('a.js', { integrity });").is_some());
        assert!(integrity_use("hull.integrity -= 5; const x = { integrity: 90 };").is_none());
        assert!(integrity_use("const hull = { integrity: 'intact' };").is_some());
        assert!(integrity_use("const { integrity: armor } = stats;").is_none());
        assert!(integrity_use("const attrs = [['integrity', h]];").is_some());
        assert!(integrity_use("el.setAttribute('integrity', h);").is_some());
    }

    #[test]
    fn device_checks_detect_safari_syntax_and_apis() {
        let src = "const r = /(?<=\\$)\\d+/;\nclass C { static { this.v = 1; } }\nconst v = /[\\p{L}--[a-z]]/v;\nimport d from './d.json' with { type: 'json' };\nconst m = /(?i:abc)/;\n{ using h = open(); }\nnavigator.requestMIDIAccess();\nnavigator.usb.requestDevice();\n";
        let res = check_bundle(&CheckBundleRequest {
            origin: "https://hearthcade.com".to_string(),
            files: vec![CheckBundleFile {
                path: "src/test.js".to_string(),
                text: src.to_string(),
                kind: "js".to_string(),
                source_type: Some("module".to_string()),
            }],
            all_paths: vec!["src/test.js".to_string(), "sfx/hit.ogg".to_string()],
        });
        assert!(res.device_summary.min_safari_infinite);
        assert!(res.device_summary.issues.len() >= 8);
    }

    #[test]
    fn originality_tokens_and_content_names() {
        let t1 = tokens_owned("let a = foo(1, \"x\");");
        let t2 = tokens_owned("let zz = barBaz(42, 'yy');");
        assert_eq!(t1, t2);
        let t_if = tokens_owned("if (a) b();");
        let t_wh = tokens_owned("while (a) b();");
        assert_ne!(t_if, t_wh);

        let fb = fingerprint_bundle(&FingerprintBundleRequest {
            texts: vec![TextEntry {
                path: "a.js".to_string(),
                text: "const a = [\"Hollow Mite\", \"Play\", \"New Game\", \"Second Wind\", `Grave Warden`];".to_string(),
            }],
            baseline_prints: vec![],
            baseline_names: vec![],
            compute_names: true,
        });
        assert_eq!(fb.names, vec!["grave warden", "hollow mite", "second wind"]);
    }
}

//! Colors for the code of an export: comments, strings, numbers and keywords of the common languages,
//! with `highlight.js`'s class names, which the styles know. It is not `highlight.js`: only the spans
//! differ from the JavaScript's document, never the text. A language it doesn't know stays plain.

use super::html::{Node, attr};

const COMMENT: &str = "hljs-comment";
const STRING: &str = "hljs-string";
const NUMBER: &str = "hljs-number";
const KEYWORD: &str = "hljs-keyword";
const LITERAL: &str = "hljs-literal";
const BUILT_IN: &str = "hljs-built_in";
const TITLE: &str = "hljs-title";
const ATTR: &str = "hljs-attr";
const VARIABLE: &str = "hljs-variable";
const SECTION: &str = "hljs-section";

/// The text with the stretches marked so far.
struct Spans<'a> {
    text: &'a str,
    nodes: Vec<Node>,
    /// Where the plain text not yet kept begins.
    plain: usize,
}

impl<'a> Spans<'a> {
    fn new(text: &'a str) -> Self {
        Self { text, nodes: Vec::new(), plain: 0 }
    }

    fn mark(&mut self, from: usize, to: usize, class: &'static str) {
        if to <= from {
            return;
        }
        self.keep(from);
        self.nodes.push(Node::element("span", vec![attr("class", class)], vec![Node::text(&self.text[from..to])]));
        self.plain = to;
    }

    fn keep(&mut self, to: usize) {
        if to > self.plain {
            self.nodes.push(Node::text(&self.text[self.plain..to]));
            self.plain = to;
        }
    }

    fn done(mut self) -> Vec<Node> {
        self.keep(self.text.len());
        self.nodes
    }
}

/// How a language with words, strings and comments is written.
#[derive(Clone, Copy)]
struct Syntax {
    line: &'static [&'static str],
    block: &'static [(&'static str, &'static str)],
    /// The marks a string opens and closes with.
    quotes: &'static str,
    /// Those of them whose string may run over lines.
    long: &'static str,
    /// Three quotes open a string too.
    triple: bool,
    keywords: &'static str,
    literals: &'static str,
    built_ins: &'static str,
    /// The words after which a name is being defined.
    defines: &'static str,
    /// Keywords count in any letter case.
    any_case: bool,
}

const PLAIN: Syntax =
    Syntax { line: &[], block: &[], quotes: "\"'", long: "", triple: false, keywords: "", literals: "", built_ins: "", defines: "", any_case: false };

const C_LIKE: Syntax = Syntax { line: &["//"], block: &[("/*", "*/")], literals: "true false null nil nullptr NULL", ..PLAIN };

const SCRIPT: Syntax = Syntax {
    quotes: "\"'`",
    long: "`",
    keywords: "abstract any as async await boolean break case catch class const continue debugger declare default delete do else enum export extends \
        finally for from function get if implements import in instanceof interface is keyof let namespace never new number of private protected public \
        readonly return satisfies set static string super switch symbol this throw try type typeof unknown var void while with yield",
    literals: "true false null undefined NaN Infinity",
    built_ins: "console window document Array Object Map Set Promise JSON Math String Number Boolean Date Error RegExp Symbol",
    defines: "function class interface",
    ..C_LIKE
};

const PYTHON: Syntax = Syntax {
    line: &["#"],
    triple: true,
    keywords: "and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match \
        nonlocal not or pass raise return try while with yield",
    literals: "True False None",
    built_ins: "abs all any bool bytes dict dir enumerate filter float format int isinstance len list map max min object open print range repr reversed \
        round set sorted str sum super tuple type zip",
    defines: "def class",
    ..PLAIN
};

const RUST: Syntax = Syntax {
    quotes: "\"",
    long: "\"",
    keywords: "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self \
        static struct super trait type unsafe use where while",
    literals: "true false",
    built_ins: "bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String Vec Option Result Box Some None Ok Err println format \
        vec assert assert_eq panic",
    defines: "fn struct enum trait type mod",
    ..C_LIKE
};

const GO: Syntax = Syntax {
    quotes: "\"'`",
    long: "`",
    keywords: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct \
        switch type var",
    literals: "true false nil iota",
    built_ins: "append bool byte cap close complex copy delete error float32 float64 imag int int8 int16 int32 int64 len make new panic print println \
        real recover rune string uint uint8 uint16 uint32 uint64 uintptr",
    defines: "func type",
    ..C_LIKE
};

const JAVA: Syntax = Syntax {
    triple: true,
    keywords: "abstract actor alignas associatedtype async auto await base bool break byte case catch char class companion const constexpr continue data \
        decltype default defer delegate delete do double else enum explicit export extends extension extern final finally float for foreach fun func \
        goto guard if implements import in init inline inout instanceof int interface internal is lateinit let long mutable namespace new noexcept \
        object open operator out override package private protected protocol public readonly record ref register return sealed self short signed \
        sizeof static struct super suspend switch synchronized template this throw throws transient try typealias typedef typename union unsigned \
        using val var virtual void volatile when where while yield",
    built_ins: "std string String System Console printf print println malloc free size_t",
    defines: "class struct enum interface protocol fun func record object",
    ..C_LIKE
};

const SHELL: Syntax = Syntax {
    line: &["#"],
    quotes: "\"'`",
    long: "\"'`",
    keywords: "case do done elif else esac fi for function if in local return select then time until while export",
    literals: "true false",
    built_ins: "alias bg break cd command continue echo eval exec exit fg getopts hash jobs kill printf pwd read readonly set shift source test trap \
        type ulimit umask unset wait",
    ..PLAIN
};

const SQL: Syntax = Syntax {
    line: &["--"],
    block: &[("/*", "*/")],
    quotes: "\"'`",
    long: "'",
    keywords: "add all alter and any as asc begin between by cascade case check column commit constraint create cross database default delete desc \
        distinct drop else end except exists explain foreign from full group having if in index inner insert intersect into is join key left like \
        limit not offset on or order outer over partition primary references returning right rollback select set table then transaction trigger \
        union unique update using values view when where with",
    literals: "true false null unknown",
    built_ins: "avg coalesce count lower max min now sum upper integer int bigint text varchar boolean timestamp date numeric real blob",
    any_case: true,
    ..PLAIN
};

const CSS: Syntax = Syntax { block: &[("/*", "*/")], ..PLAIN };
const SCSS: Syntax = Syntax { line: &["//"], ..CSS };

/// The colored text of a block that names `language`, or nothing for one that stays plain.
pub(super) fn highlight(language: &str, text: &str) -> Option<Vec<Node>> {
    let mut spans = Spans::new(text);
    match language.to_ascii_lowercase().as_str() {
        "javascript" | "js" | "jsx" | "mjs" | "cjs" | "typescript" | "ts" | "tsx" | "mts" | "cts" => words(&mut spans, SCRIPT),
        "json" | "jsonc" | "json5" => json(&mut spans),
        "python" | "py" | "gyp" | "ipython" => words(&mut spans, PYTHON),
        "rust" | "rs" => words(&mut spans, RUST),
        "go" | "golang" => words(&mut spans, GO),
        "java" | "jsp" | "kotlin" | "kt" | "kts" | "swift" | "c" | "h" | "cpp" | "cc" | "c++" | "h++" | "hpp" | "hh" | "hxx" | "cxx" | "csharp" | "cs"
        | "c#" => words(&mut spans, JAVA),
        "bash" | "sh" | "zsh" | "shell" | "console" | "shellsession" => words(&mut spans, SHELL),
        "sql" => words(&mut spans, SQL),
        "css" => words(&mut spans, CSS),
        "scss" | "less" => words(&mut spans, SCSS),
        "xml" | "html" | "xhtml" | "svg" | "rss" | "atom" | "plist" | "xsd" | "xsl" | "wsf" | "xjb" => markup(&mut spans),
        "yaml" | "yml" => settings(&mut spans, ':'),
        "toml" | "ini" => settings(&mut spans, '='),
        "markdown" | "md" | "mkdown" | "mkd" => prose(&mut spans),
        "diff" | "patch" => diff(&mut spans),
        _ => return None,
    }
    Some(spans.done())
}

/// Where the string that opens at `at` ends: past its closing mark, else at the end of its line, or
/// of the text for one that may run over lines.
fn string_end(text: &str, at: usize, quote: char, long: bool) -> usize {
    let mut escaped = false;
    for (i, c) in text[at + quote.len_utf8()..].char_indices() {
        let end = at + quote.len_utf8() + i;
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            c if c == quote => return end + c.len_utf8(),
            '\n' if !long => return end,
            _ => {}
        }
    }
    text.len()
}

/// Past the next `close` after `at`, or the end of the text.
fn past(text: &str, at: usize, close: &str) -> usize {
    text[at..].find(close).map_or(text.len(), |i| at + i + close.len())
}

fn line_end(text: &str, at: usize) -> usize {
    text[at..].find('\n').map_or(text.len(), |i| at + i)
}

fn run_end(text: &str, at: usize, keep: impl Fn(char) -> bool) -> usize {
    text[at..].find(|c| !keep(c)).map_or(text.len(), |i| at + i)
}

/// Past the number that starts at `at`: digits, separators, a fraction, an exponent and a suffix.
fn number_end(text: &str, at: usize) -> usize {
    let bytes = text.as_bytes();
    let based = text[at..].get(..2).is_some_and(|start| ["0x", "0b", "0o"].iter().any(|base| start.eq_ignore_ascii_case(base)));
    let mut end = at + 1;
    while let Some(&byte) = bytes.get(end) {
        let fraction = byte == b'.' && bytes.get(end + 1).is_some_and(u8::is_ascii_digit);
        let exponent = !based && matches!(byte, b'+' | b'-') && matches!(bytes[end - 1], b'e' | b'E');
        if !(byte.is_ascii_alphanumeric() || byte == b'_' || fraction || exponent) {
            break;
        }
        end += 1;
    }
    end
}

/// The end of a Rust raw string (`r"…"`, `r#"…"#`) that starts at `at`, when one does.
fn raw_string(text: &str, at: usize) -> Option<usize> {
    let rest = text[at..].strip_prefix('r').or_else(|| text[at..].strip_prefix("br"))?;
    let hashes = rest.len() - rest.trim_start_matches('#').len();
    rest[hashes..].starts_with('"').then(|| past(text, text.len() - rest.len() + hashes + 1, &format!("\"{}", &rest[..hashes])))
}

/// The end of the character literal at `at`: a `'` that is not one starts a lifetime.
fn char_end(text: &str, at: usize) -> Option<usize> {
    let mut chars = text[at + 1..].chars();
    let first = chars.next()?;
    if first == '\\' {
        let end = string_end(text, at, '\'', false);
        return text[..end].ends_with('\'').then_some(end);
    }
    (chars.next() == Some('\'')).then(|| at + first.len_utf8() + 2)
}

fn words(spans: &mut Spans<'_>, syntax: Syntax) {
    let text = spans.text;
    let listed = |list: &str, word: &str| list.split_whitespace().any(|known| if syntax.any_case { known.eq_ignore_ascii_case(word) } else { known == word });
    let shell = syntax.line == ["#"] && syntax.built_ins == SHELL.built_ins;
    let css = syntax.block == CSS.block && syntax.keywords.is_empty();
    let rust = syntax.keywords == RUST.keywords;
    let c_like = syntax.keywords == JAVA.keywords;
    let mut at = 0;
    let mut naming = false;
    let mut before = '\n';
    while at < text.len() {
        let rest = &text[at..];
        let Some(c) = rest.chars().next() else { break };
        let mut end = at + c.len_utf8();
        // In a shell a `#` inside a word, as in `$#`, starts no comment.
        if syntax.line.iter().any(|mark| rest.starts_with(mark)) && (!shell || before.is_whitespace() || before == ';') {
            end = line_end(text, at);
            spans.mark(at, end, COMMENT);
        } else if let Some((_, close)) = syntax.block.iter().find(|(open, _)| rest.starts_with(open)) {
            end = past(text, at + 2, close);
            spans.mark(at, end, COMMENT);
        } else if rust && let Some(close) = raw_string(text, at).filter(|_| !(before.is_alphanumeric() || before == '_')) {
            end = close;
            spans.mark(at, end, STRING);
        } else if rust && c == '\'' {
            if let Some(close) = char_end(text, at) {
                end = close;
                spans.mark(at, end, STRING);
            }
        } else if syntax.triple && (rest.starts_with("\"\"\"") || rest.starts_with("'''")) {
            end = past(text, at + 3, &rest[..3]);
            spans.mark(at, end, STRING);
        } else if syntax.quotes.contains(c) {
            end = string_end(text, at, c, syntax.long.contains(c));
            spans.mark(at, end, STRING);
        } else if shell && c == '$' {
            end = match rest[1..].chars().next() {
                Some('{') => past(text, at + 2, "}"),
                Some(first) if first.is_alphanumeric() || first == '_' => run_end(text, at + 1, |c| c.is_alphanumeric() || c == '_'),
                Some(first) if "#?@*!$-".contains(first) => at + 2,
                _ => end,
            };
            if end > at + 1 {
                spans.mark(at, end, VARIABLE);
            }
        } else if c.is_ascii_digit() {
            end = number_end(text, at);
            // A measure in CSS keeps its unit, or its percent sign.
            if css && text[end..].starts_with('%') {
                end += 1;
            }
            spans.mark(at, end, NUMBER);
        } else if css && c == '#' && rest[1..].chars().next().is_some_and(|c| c.is_ascii_hexdigit()) {
            end = run_end(text, at + 1, |c| c.is_alphanumeric() || c == '-' || c == '_');
            if rest[1..end - at].chars().all(|c| c.is_ascii_hexdigit()) {
                spans.mark(at, end, NUMBER);
            }
        } else if (css && c == '@') || (c_like && c == '#' && before == '\n') {
            end = run_end(text, at + 1, |c| c.is_alphabetic() || c == '-');
            spans.mark(at, end, KEYWORD);
        } else if c.is_alphabetic() || c == '_' || c == '$' {
            end = run_end(text, at, |c| c.is_alphanumeric() || c == '_' || c == '$' || (css && c == '-') || (shell && c == '-'));
            let word = &text[at..end];
            // A member such as `a.default` is a name, not a keyword.
            let member = before == '.';
            if naming {
                spans.mark(at, end, TITLE);
            } else if !member && listed(syntax.keywords, word) {
                spans.mark(at, end, KEYWORD);
            } else if !member && listed(syntax.literals, word) {
                spans.mark(at, end, LITERAL);
            } else if !member && listed(syntax.built_ins, word) {
                spans.mark(at, end, BUILT_IN);
            }
            naming = !member && listed(syntax.defines, word);
        }
        // Only space may stand between such a word and the name.
        if !(c.is_whitespace() || c.is_alphabetic() || c == '_' || c == '$') {
            naming = false;
        }
        before = text[at..end].chars().next_back().unwrap_or(c);
        at = end;
    }
}

fn json(spans: &mut Spans<'_>) {
    let text = spans.text;
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let Some(c) = rest.chars().next() else { break };
        let mut end = at + c.len_utf8();
        if rest.starts_with("//") {
            end = line_end(text, at);
            spans.mark(at, end, COMMENT);
        } else if rest.starts_with("/*") {
            end = past(text, at + 2, "*/");
            spans.mark(at, end, COMMENT);
        } else if c == '"' || c == '\'' {
            end = string_end(text, at, c, false);
            let key = text[end..].trim_start().starts_with(':');
            spans.mark(at, end, if key { ATTR } else { STRING });
        } else if c.is_ascii_digit() || (c == '-' && rest[1..].starts_with(|next: char| next.is_ascii_digit())) {
            end = number_end(text, at);
            spans.mark(at, end, NUMBER);
        } else if c.is_alphabetic() {
            end = run_end(text, at, char::is_alphanumeric);
            if matches!(&text[at..end], "true" | "false" | "null") {
                spans.mark(at, end, LITERAL);
            }
        }
        at = end;
    }
}

/// HTML and XML: comments, and the attributes and values inside tags.
fn markup(spans: &mut Spans<'_>) {
    let text = spans.text;
    let name = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | ':' | '.');
    let mut at = 0;
    let mut inside = false;
    while at < text.len() {
        let rest = &text[at..];
        let Some(c) = rest.chars().next() else { break };
        let mut end = at + c.len_utf8();
        if rest.starts_with("<!--") {
            end = past(text, at + 4, "-->");
            spans.mark(at, end, COMMENT);
        } else if c == '<' {
            end = at + 1 + usize::from(rest[1..].starts_with(['/', '!', '?']));
            let after = run_end(text, end, name);
            if after > end {
                spans.mark(end, after, "hljs-name");
                end = after;
                inside = true;
            }
        } else if inside && c == '>' {
            inside = false;
        } else if inside && (c == '"' || c == '\'') {
            end = past(text, at + 1, &rest[..1]);
            spans.mark(at, end, STRING);
        } else if inside && name(c) {
            end = run_end(text, at, name);
            spans.mark(at, end, ATTR);
        }
        at = end;
    }
}

/// YAML, TOML and INI, line by line: sections, keys, comments and values.
fn settings(spans: &mut Spans<'_>, assign: char) {
    let text = spans.text;
    let mut start = 0;
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let mut at = body.len() - body.trim_start_matches([' ', '\t', '-']).len();
        if assign == '=' && body[at..].starts_with('[') {
            let end = body[at..].rfind(']').map_or(body.len(), |i| at + i + 1);
            spans.mark(start + at, start + end, SECTION);
            at = end;
        } else {
            // A key: up to the mark that gives it its value.
            let key = body[at..].find([assign, '#', '"', '\'', '{', '[']);
            if let Some(found) = key.filter(|&i| body[at + i..].starts_with(assign)) {
                let after = at + found + 1;
                if assign == '=' || body[after..].is_empty() || body[after..].starts_with([' ', '\t']) {
                    let end = if assign == ':' { after } else { at + body[at..at + found].trim_end().len() };
                    spans.mark(start + at, start + end, ATTR);
                    at = after;
                }
            }
        }
        let mut before = ' ';
        while at < body.len() {
            let rest = &body[at..];
            let Some(c) = rest.chars().next() else { break };
            let mut end = at + c.len_utf8();
            if (c == '#' || (assign == '=' && c == ';')) && (before == ' ' || before == '\t') {
                end = body.len();
                spans.mark(start + at, start + end, COMMENT);
            } else if (c == '"' || c == '\'') && !before.is_alphanumeric() {
                end = string_end(body, at, c, false);
                spans.mark(start + at, start + end, STRING);
            } else if c.is_alphanumeric() || (c == '-' && rest[1..].starts_with(|next: char| next.is_ascii_digit())) {
                end = run_end(body, at + 1, |c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '+'));
                let word = &body[at..end];
                // Only a value that stands alone is a number: "2 days" is words.
                if ["true", "false", "null", "yes", "no", "on", "off"].iter().any(|known| word.eq_ignore_ascii_case(known)) {
                    spans.mark(start + at, start + end, LITERAL);
                } else if word.trim_start_matches('-').starts_with(|c: char| c.is_ascii_digit()) && before != '/' {
                    spans.mark(start + at, start + end, NUMBER);
                }
            }
            before = body[at..end].chars().next_back().unwrap_or(c);
            at = end;
        }
        start += line.len();
    }
}

/// Markdown: headings, quotes and code.
fn prose(spans: &mut Spans<'_>) {
    let text = spans.text;
    let mut start = 0;
    let mut fenced = false;
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let fence = body.trim_start().starts_with("```") || body.trim_start().starts_with("~~~");
        if fence || fenced {
            fenced ^= fence;
            spans.mark(start, start + body.len(), "hljs-code");
        } else if body.starts_with('#') {
            spans.mark(start, start + body.len(), SECTION);
        } else if body.starts_with('>') {
            spans.mark(start, start + body.len(), "hljs-quote");
        } else {
            let mut at = 0;
            while let Some(open) = body[at..].find('`').map(|i| at + i) {
                let Some(close) = body[open + 1..].find('`').map(|i| open + 2 + i) else { break };
                spans.mark(start + open, start + close, "hljs-code");
                at = close;
            }
        }
        start += line.len();
    }
}

fn diff(spans: &mut Spans<'_>) {
    let text = spans.text;
    let mut start = 0;
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let class = if ["+++", "---", "===", "***", "Index:"].iter().any(|head| body.starts_with(head)) {
            Some(COMMENT)
        } else if body.starts_with("@@") {
            Some("hljs-meta")
        } else if body.starts_with('+') {
            Some("hljs-addition")
        } else if body.starts_with('-') {
            Some("hljs-deletion")
        } else {
            None
        };
        if let Some(class) = class {
            spans.mark(start, start + body.len(), class);
        }
        start += line.len();
    }
}

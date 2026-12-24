//! A fault of the parser: a line that starts with one of a few marks or letters is never read as a
//! table's row (`item | price` over `--- | ---` is no table, and a row `int | 4` ends one). Such rows
//! are given the leading pipe that changes nothing in a table, and the text is read again.

use std::sync::LazyLock;

use markdown::mdast::Node as Md;
use regex::Regex;

use crate::rx;

/// The first characters of the lines the parser passes over.
const PASSED: [char; 9] = ['#', '$', '`', '~', '*', '_', '{', 'e', 'i'];

/// Where the code and HTML blocks are, whose lines are left as written.
fn blocks(node: &Md, out: &mut Vec<(usize, usize)>) {
    if let (Md::Code(_) | Md::Html(_), Some(position)) = (node, node.position()) {
        out.push((position.start.offset, position.end.offset));
    }
    for child in node.children().map(Vec::as_slice).unwrap_or_default() {
        blocks(child, out);
    }
}

/// How many cells a row has.
fn cells(row: &str) -> usize {
    let row = row.trim_matches([' ', '\t']);
    let row = row.strip_prefix('|').unwrap_or(row);
    let mut count = 1;
    let mut escaped = false;
    for (at, c) in row.char_indices() {
        // A pipe at the very end closes the last cell.
        if c == '|' && !escaped && at + 1 < row.len() {
            count += 1;
        }
        escaped = c == '\\' && !escaped;
    }
    count
}

/// The text with those pipes put in, or nothing when it needs none.
pub(super) fn with_pipes(text: &str, tree: &Md) -> Option<String> {
    static DELIMITER: LazyLock<Regex> = LazyLock::new(|| rx::js(r"^\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$"));
    // What a row can't start with without being something else: a heading, a fence, a list, a rule,
    // a quote or HTML.
    static BLOCK: LazyLock<Regex> = LazyLock::new(|| rx::js(r"^(#{1,6}([ \t]|$)|```|~~~|[-+*]([ \t]|$)|[0-9]{1,9}[.)]([ \t]|$)|([*_-][ \t]*){3,}$|[<>])"));
    static MARKER: LazyLock<Regex> = LazyLock::new(|| rx::js(r"^([-+*]|[0-9]{1,9}[.)])[ \t]+"));
    if !text.contains('|') {
        return None;
    }
    let mut kept = Vec::new();
    blocks(tree, &mut kept);
    // Each line's words after the marks of the quotes and lists it is in, and where they begin.
    let mut start = 0;
    let lines: Vec<(usize, &str)> = text
        .split_inclusive('\n')
        .map(|line| {
            let body = line.trim_end_matches(['\n', '\r']);
            let mut words = body.trim_start_matches([' ', '\t', '>']);
            if let Some(marker) = MARKER.find(words) {
                words = &words[marker.end()..];
            }
            let at = start + body.len() - words.len();
            start += line.len();
            (at, words)
        })
        .collect();
    let written = |at: usize| !kept.iter().any(|&(from, to)| at >= from && at < to);
    let mut pipes = Vec::new();
    for (i, pair) in lines.windows(2).enumerate() {
        let [(head_at, head), (rule_at, rule)] = pair else { continue };
        if !rule.contains(['|', ':']) || !DELIMITER.is_match(rule) || head.is_empty() || !written(*rule_at) || cells(head) != cells(rule) {
            continue;
        }
        let rows = lines[i + 2..].iter().take_while(|(at, words)| !words.is_empty() && !BLOCK.is_match(words) && written(*at));
        for (at, words) in std::iter::once(&(*head_at, *head)).chain(rows) {
            if words.starts_with(PASSED) && !BLOCK.is_match(words) {
                pipes.push(*at);
            }
        }
    }
    if pipes.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(text.len() + pipes.len());
    let mut from = 0;
    for at in pipes {
        out.push_str(&text[from..at]);
        out.push('|');
        from = at;
    }
    out.push_str(&text[from..]);
    Some(out)
}

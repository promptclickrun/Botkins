//! `PROACTIVE_PREFERENCES.md`: what a bot tells its people about on its own, and what it never
//! does. A profile file in plain Markdown, one `## ` section for each part, which the person and the
//! bot both edit. Follows `proactive-preferences.mjs`. Nothing here reads a file or asks a model.

use std::sync::LazyLock;

use bk_base::{Json, Map, Value, js, json::json};
use fancy_regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::jsre::{re, replace_all, test};

/// The file.
pub const PREFERENCES_FILE: &str = "PROACTIVE_PREFERENCES.md";
/// The notes on this computer.
pub const TOOLS_FILE: &str = "TOOLS.md";
/// The section of what the bot may tell.
pub const TELL: &str = "Tell me about";
/// The section of hard silences.
pub const NEVER: &str = "Never tell me about";
/// The sections, in the order a new file has them and a missing one is put back in.
pub const SECTIONS: [&str; 7] =
    [TELL, NEVER, "Verification bar for alerts", "Validate pending records before surfacing", "No repeat confirmations", "When", "How"];

/// The file a new bot starts with.
pub const DEFAULT_PREFERENCES: &str = "# Proactive preferences

What I tell you about on my own, and what I never bring up. Edit it in your own words, one item per line.

## Tell me about

## Never tell me about

## Verification bar for alerts

## Validate pending records before surfacing
- Before raising something pending (an order, a booking, a request), check that it is still open.

## No repeat confirmations
- Don't ask me to confirm what I already confirmed or decided.
- Don't raise the same thing again unless a new fact changed it.

## When
- Keep to my quiet hours. Time-sensitive things first.

## How
- Short: what happened, why it matters now, and one next step.
";

static HEADING: LazyLock<Regex> = LazyLock::new(|| re(r"^(#{1,2})[ \t]+(.*?)[ \t]*#*[ \t]*$", ""));
static COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"<!--[\s\S]*?-->", "g"));
static BULLET: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(?:[-*+]|\d+[.)])\s+", ""));
static CHECKBOX: LazyLock<Regex> = LazyLock::new(|| re(r"^\[[ x]\]\s+", "i"));
static TRAILING: LazyLock<Regex> = LazyLock::new(|| re(r"[.,;:!?]+$", ""));
static TOPIC_LEAD: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:about|me about)\s+", "i"));
static ANSWER: LazyLock<Regex> = LazyLock::new(|| re(r"^\W*(yes|no)\b\W*(\d+)?", "i"));

/// An older factory-written verification section, which a newer file leaves empty.
pub fn upgrade_preferences(text: &str) -> String {
    let old = "## Verification bar for alerts\n- Alert only on facts checked at their source (the calendar, the inbox, the account), never on a guess or an earlier reply.\n- Say where each fact came from.\n\n## Validate pending records before surfacing";
    text.replacen(old, "## Verification bar for alerts\n\n## Validate pending records before surfacing", 1)
}

/// Words as they are compared: one form of quotes and spaces, lower case.
pub fn fold(value: &str) -> String {
    let normal: String = value.nfkc().collect();
    let quoted = normal.replace(['\u{2018}', '\u{2019}'], "'").replace(['\u{201C}', '\u{201D}'], "\"");
    let mut out = String::new();
    let mut gap = false;
    for c in quoted.chars() {
        if js::is_space(c) {
            gap = true;
        } else {
            if gap {
                out.push(' ');
            }
            gap = false;
            out.push(c);
        }
    }
    if gap {
        out.push(' ');
    }
    js::trim(&out).to_lowercase()
}

/// A part of the file: a heading and the lines under it. The first has no heading.
#[derive(Clone, Debug)]
pub struct Block {
    pub name: Option<String>,
    pub raw: Option<String>,
    pub lines: Vec<String>,
}

/// The text as blocks: what comes before the first heading, then each `#` or `##` heading with its lines.
pub fn blocks(text: &str) -> Vec<Block> {
    let mut out = vec![Block { name: None, raw: None, lines: Vec::new() }];
    for line in text.replace("\r\n", "\n").replace('\r', "\n").split('\n') {
        if let Ok(Some(found)) = HEADING.captures(line) {
            let name = (found.get(1).map(|m| m.as_str()) == Some("##")).then(|| found.get(2).map(|m| m.as_str().to_owned()).unwrap_or_default());
            out.push(Block { name, raw: Some(line.to_owned()), lines: Vec::new() });
        } else if let Some(last) = out.last_mut() {
            last.lines.push(line.to_owned());
        }
    }
    out
}

/// The blocks as text again.
pub fn join(list: &[Block]) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for block in list {
        if let Some(raw) = &block.raw {
            lines.push(raw);
        }
        lines.extend(block.lines.iter().map(String::as_str));
    }
    lines.join("\n")
}

/// Whether a heading names a section: the same words, perhaps followed by a note like "(set in March)".
pub fn names(heading: &str, section: &str) -> bool {
    let h = fold(heading);
    let s = fold(section);
    if h == s {
        return true;
    }
    match h.strip_prefix(&s) {
        Some(rest) => rest.chars().next().is_some_and(|c| js::is_space(c) || matches!(c, '(' | ':' | '-' | '\u{2013}' | '\u{2014}')),
        None => false,
    }
}

fn find(list: &[Block], section: &str) -> Option<usize> {
    list.iter().position(|b| b.name.as_deref().is_some_and(|name| names(name, section)))
}

/// A section's text without its heading, trimmed, or nothing when the file has no such section.
pub fn section_text(text: &str, section: &str) -> String {
    let list = blocks(text);
    find(&list, section).map(|at| js::trim(&list[at].lines.join("\n")).to_owned()).unwrap_or_default()
}

/// The file with one section's text replaced, every other byte kept. A section the file lacks goes
/// after the last earlier one it has, or at the end.
pub fn set_section(text: &str, section: &str, body: &str) -> String {
    let mut list = blocks(text);
    let value = js::trim(&body.replace("\r\n", "\n").replace('\r', "\n")).to_owned();
    let lines: Vec<String> = if value.is_empty() {
        vec![String::new()]
    } else {
        std::iter::once(String::new()).chain(value.split('\n').map(str::to_owned)).chain(std::iter::once(String::new())).collect()
    };
    if let Some(at) = find(&list, section) {
        list[at].lines = lines;
        return join(&list);
    }
    let order = SECTIONS.iter().position(|s| names(s, section));
    let mut at = list.len() as isize - 1;
    for earlier in &SECTIONS[..order.unwrap_or(0)] {
        if let Some(found) = find(&list, earlier) {
            at = found as isize;
        }
    }
    let at = at.max(0) as usize;
    // The block it goes after ends with one blank line, so the heading never runs into its text.
    let before = &mut list[at];
    while before.lines.last().is_some_and(String::is_empty) {
        before.lines.pop();
    }
    before.lines.push(String::new());
    list.insert(at + 1, Block { name: Some(section.to_owned()), raw: Some(format!("## {section}")), lines });
    join(&list)
}

/// The items of a section: its bullet lines or plain lines without their markers. Comments and
/// empty lines are not items.
pub fn section_items(text: &str, section: &str) -> Vec<String> {
    let body = replace_all(&COMMENT, &section_text(text, section), "");
    body.split('\n')
        .map(|line| {
            let line = replace_all(&BULLET, line, "");
            js::trim(&replace_all(&CHECKBOX, &line, "")).to_owned()
        })
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect()
}

/// What an alert must never be about.
pub fn never_items(text: &str) -> Vec<String> {
    section_items(text, NEVER)
}

fn escape(word: &str) -> String {
    let mut out = String::new();
    for c in word.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// An item as a pattern: its words in order, whatever the case, at word edges.
fn item_pattern(item: &str) -> Option<Regex> {
    let folded = fold(item);
    let words = js::trim(&replace_all(&TRAILING, &folded, "")).to_owned();
    if words.is_empty() {
        return None;
    }
    let body = words.split(' ').map(escape).collect::<Vec<_>>().join("\\s+");
    Some(re(&format!("(?<![\\p{{L}}\\p{{N}}]){body}(?![\\p{{L}}\\p{{N}}])"), "i"))
}

fn visible_text(value: &Value) -> Option<&str> {
    value.as_str()
}

/// The first "never" item an alert's visible words name outright.
pub fn term_match(items: &[String], candidate: &Value) -> Option<String> {
    let labelled = |key: &str| {
        let v = candidate.at(key);
        let label = v.at("label");
        if label.is_null() { v } else { label }
    };
    let parts: Vec<&str> =
        [candidate.at("title"), candidate.at("why"), candidate.at("next"), candidate.at("rationale"), labelled("offer"), labelled("alternative")]
            .into_iter()
            .filter_map(visible_text)
            .collect();
    let text = fold(&parts.join("\n"));
    items.iter().find(|item| item_pattern(item).is_some_and(|p| test(&p, &text))).cloned()
}

/// The yes/no question for the cheap model, for an alert no item named outright.
pub fn silence_prompt(items: &[String], candidate: &Value) -> String {
    let mut shown = Map::new();
    let or_empty = |key: &str| if candidate.at(key).is_null() { json!("") } else { candidate.at(key).clone() };
    shown.insert("title".into(), or_empty("title"));
    shown.insert("why".into(), or_empty("why"));
    shown.insert("next".into(), or_empty("next"));
    if !candidate.at("rationale").is_null() {
        shown.insert("rationale".into(), candidate.at("rationale").clone());
    }
    if let Some(label) = candidate.at("offer").filled("label") {
        shown.insert("offer".into(), json!(label));
    }
    if let Some(label) = candidate.at("alternative").filled("label") {
        shown.insert("alternative".into(), json!(label));
    }
    let numbered = items.iter().enumerate().map(|(i, item)| format!("{}. {item}", i + 1)).collect::<Vec<_>>().join("\n");
    [
        "The person asked never to be told about these topics:".to_owned(),
        numbered,
        "An alert is about to be sent to them:".to_owned(),
        js::stringify(&Value::Object(shown)),
        "Is this alert about any of those topics? Answer \"no\", or \"yes\" and the topic's number, such as \"yes 2\". Nothing else.".to_owned(),
    ]
    .join("\n\n")
}

/// What the cheap model said: whether to stay silent and about which item, or nothing when it can't be read.
#[derive(Clone, Debug, PartialEq)]
pub struct Silence {
    pub silence: bool,
    pub item: Option<String>,
}

/// The model's answer read.
pub fn silence_answer(text: &str, items: &[String]) -> Option<Silence> {
    let found = ANSWER.captures(js::trim(text)).ok().flatten()?;
    if found.get(1).is_some_and(|m| m.as_str().eq_ignore_ascii_case("no")) {
        return Some(Silence { silence: false, item: None });
    }
    let item = found.get(2).and_then(|m| m.as_str().parse::<usize>().ok()).and_then(|n| n.checked_sub(1)).and_then(|i| items.get(i)).cloned();
    Some(Silence { silence: true, item })
}

/// Rules from before the file put under "Tell me about", word for word, after what it holds. A
/// file that already holds them is answered unchanged, so they move once.
pub fn merge_tell_me(text: &str, rules: &str) -> String {
    let base = if js::trim(text).is_empty() { DEFAULT_PREFERENCES } else { text };
    if js::trim(rules).is_empty() {
        return base.to_owned();
    }
    let held = section_text(base, TELL);
    if held.contains(js::trim(rules)) {
        return base.to_owned();
    }
    set_section(base, TELL, &if held.is_empty() { rules.to_owned() } else { format!("{held}\n{rules}") })
}

fn same(a: &str, b: &str) -> bool {
    let strip = |text: &str| replace_all(&TRAILING, &fold(text), "");
    let (x, y) = (strip(a), strip(b));
    if x.is_empty() || y.is_empty() {
        return false;
    }
    if x == y {
        return true;
    }
    // "newsletters" and "the weekly newsletters" are one topic: one names the other outright.
    item_pattern(&x).is_some_and(|p| test(&p, &y)) || item_pattern(&y).is_some_and(|p| test(&p, &x))
}

/// What a standing rule changed.
#[derive(Clone, Debug, PartialEq)]
pub struct Learned {
    pub text: String,
    pub added: bool,
    pub removed: Vec<String>,
}

/// A standing rule the person stated: "never" adds a topic to "Never tell me about", "always" to
/// "Tell me about". Either takes the same topic out of the other section, so they never disagree.
pub fn learn_rule(text: &str, rule: &str, topic: &str) -> Result<Learned, String> {
    if rule != "never" && rule != "always" {
        return Err("Choose \"never\" or \"always\".".to_owned());
    }
    let spaced = {
        let mut out = String::new();
        let mut gap = false;
        for c in topic.chars() {
            if js::is_space(c) {
                gap = true;
            } else {
                if gap {
                    out.push(' ');
                }
                gap = false;
                out.push(c);
            }
        }
        if gap {
            out.push(' ');
        }
        out
    };
    let item = replace_all(&TOPIC_LEAD, js::trim(&spaced), "");
    if item.is_empty() || js::len(&item) > 200 {
        return Err("Name the topic in a few words (up to 200 characters).".to_owned());
    }
    let mut next = if js::trim(text).is_empty() { DEFAULT_PREFERENCES.to_owned() } else { text.to_owned() };
    let (into, from) = if rule == "never" { (NEVER, TELL) } else { (TELL, NEVER) };
    let mut removed: Vec<String> = Vec::new();
    let other = section_text(&next, from);
    if !other.is_empty() {
        let kept: Vec<&str> = other
            .split('\n')
            .filter(|line| {
                let bare = js::trim(&replace_all(&BULLET, line, "")).to_owned();
                if !bare.is_empty() && same(&bare, &item) {
                    removed.push(bare);
                    return false;
                }
                true
            })
            .collect();
        if !removed.is_empty() {
            next = set_section(&next, from, &kept.join("\n"));
        }
    }
    let strip = |text: &str| replace_all(&TRAILING, &fold(text), "");
    let held = section_items(&next, into);
    let added = !held.iter().any(|line| strip(line) == strip(&item));
    if added {
        let body = section_text(&next, into);
        next = set_section(&next, into, &format!("{}- {item}", if body.is_empty() { String::new() } else { format!("{body}\n") }));
    }
    Ok(Learned { text: next, added, removed })
}

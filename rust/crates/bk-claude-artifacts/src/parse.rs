//! What a run of Claude Code said, read back: the link, the list, the page, whether it is private, the anchors of a page
//! (`parseArtifactUrl`, `parseArtifactList`, `parseArtifactReadHtml`, `parseUpdateVisibilityPrompt`, `parsePublishVisibilityResult`,
//! `extractAnchors` of `claude-artifacts.mjs`).

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Json, Map, Value, js, json::json};
use regex::Regex;

use crate::{
    prompt::{ARTIFACT_URL, EXACT_ARTIFACT_URL},
    text::{JS_SPACE, pattern, sanitize_meta},
};

/// The link a run answered: out of its tool results first, then its final text, as one JSON, a stream of JSON lines or plain text.
pub fn parse_artifact_url(output: &Value) -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    match output {
        Value::String(text) => {
            let trimmed = js::trim(text);
            if trimmed.starts_with('{') {
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                    return parse_artifact_url(&parsed);
                }
                // Not one JSON: perhaps a stream of them, a line each.
                let events: Vec<Value> =
                    trimmed.split('\n').map(js::trim).filter(|line| !line.is_empty()).filter_map(|line| serde_json::from_str(line).ok()).collect();
                if !events.is_empty() {
                    return parse_artifact_url(&Value::Array(events));
                }
            }
            candidates.push(trimmed.to_owned());
        }
        Value::Array(events) => {
            for event in events {
                if event.text("type") == Some("user") {
                    for block in event.at("message").list("content") {
                        if block.text("type") == Some("tool_result")
                            && let Some(content) = block.at("content").as_str()
                        {
                            candidates.push(content.to_owned());
                        }
                    }
                }
            }
            for event in events {
                if event.text("type") == Some("result")
                    && let Some(result) = event.at("result").as_str()
                {
                    candidates.push(result.to_owned());
                }
                if event.text("type") == Some("assistant") {
                    for block in event.at("message").list("content") {
                        if block.text("type") == Some("text")
                            && let Some(text) = block.at("text").as_str()
                        {
                            candidates.push(text.to_owned());
                        }
                    }
                }
            }
        }
        Value::Object(_) => {
            candidates.extend(output.list("toolResults").iter().filter_map(|item| item.as_str().map(str::to_owned)));
            candidates.extend(output.at("result").as_str().map(str::to_owned));
            candidates.extend(output.at("url").as_str().map(str::to_owned));
        }
        _ => {}
    }
    candidates.iter().find_map(|text| ARTIFACT_URL.find(text).map(|found| found.as_str().to_owned()))
}

/// The texts of tool results and of a final answer, the ones that are strings.
fn combine(tool_results: &[&str], fallback: Option<&str>) -> String {
    tool_results.iter().copied().chain(fallback).collect::<Vec<_>>().join("\n")
}

static BULLET: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"\A[{JS_SPACE}]*[-*][{JS_SPACE}]*")));
static PINNED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\bpinned\b)"));
static UPDATED: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i-u:updated)[\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]+([0-9T:.-]+)"));
static BEFORE_DASH: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"[{JS_SPACE}]*[—–-][{JS_SPACE}]*\z")));
static GROUP_OF_ONE: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"\A\([^)]*\)[{JS_SPACE}]*")));

fn untitled(title: String) -> String {
    if title.is_empty() { "Untitled artifact".to_owned() } else { title }
}

/// The rows of a list answer: "- (mine, pinned) Title — https://claude.ai/artifact/ID — updated 2026-11-17", or the JSON a stand-in
/// program writes. Each row is `{ title, url, pinned?, updated? }`.
pub fn parse_artifact_list(tool_results: &[&str], fallback: Option<&str>) -> Vec<Value> {
    let combined = combine(tool_results, fallback);
    let mut items: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for line in combined.split('\n') {
        let Some(found) = ARTIFACT_URL.find(line) else { continue };
        let url = found.as_str().to_owned();
        if !seen.insert(url.clone()) {
            continue;
        }
        let cleaned = js::trim(&BULLET.replace(line, "")).to_owned();
        let pinned = PINNED.is_match(&cleaned);
        let updated = UPDATED.captures(&cleaned).map(|found| found[1].to_owned());
        let before = cleaned.find(&url).map_or(cleaned.as_str(), |at| &cleaned[..at]);
        let before = js::trim(&BEFORE_DASH.replace(before, "")).to_owned();
        let title = untitled(js::trim(&GROUP_OF_ONE.replace(&before, "")).to_owned());
        let mut row = Map::new();
        row.insert("title".into(), title.into());
        row.insert("url".into(), url.into());
        if pinned {
            row.insert("pinned".into(), true.into());
        }
        if let Some(updated) = updated {
            row.insert("updated".into(), updated.into());
        }
        items.push(Value::Object(row));
    }
    if items.is_empty()
        && let Some(start) = combined.find('{')
        && let Ok(parsed) = serde_json::from_str::<Value>(&combined[start..])
    {
        for row in parsed.list("artifacts") {
            let Some(url) = row.at("url").as_str().map(js::trim).filter(|url| EXACT_ARTIFACT_URL.is_match(url)) else { continue };
            let mut item = Map::new();
            item.insert("title".into(), untitled(sanitize_meta(row.at("title"), 120)).into());
            item.insert("url".into(), url.into());
            if row.truthy("pinned") {
                item.insert("pinned".into(), true.into());
            }
            if let Some(updated) = row.at("updated").as_str() {
                item.insert("updated".into(), updated.into());
            }
            items.push(Value::Object(item));
        }
    }
    items
}

static TAGGED_HTML: LazyLock<Regex> =
    LazyLock::new(|| pattern(&format!(r"(?i-u:<cowritten-artifact-html>)[{JS_SPACE}]*((?s:.*?))[{JS_SPACE}]*(?i-u:</cowritten-artifact-html>)")));
static BARE_HTML: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"\A(?:(?i-u:<!doctype)[{JS_SPACE}]+(?i-u:html)|(?i-u:<html)(?-u:\b))")));

/// The page of a read answer: between the tags Claude Code puts round it, else a text that is a whole page.
pub fn parse_artifact_read_html(tool_results: &[&str], fallback: Option<&str>) -> Option<String> {
    let sources: Vec<&str> = tool_results.iter().copied().chain(fallback).collect();
    for text in &sources {
        if let Some(tagged) = TAGGED_HTML.captures(text) {
            return Some(js::trim(&tagged[1]).to_owned());
        }
    }
    sources.iter().map(|text| js::trim(text)).find(|trimmed| BARE_HTML.is_match(trimmed)).map(str::to_owned)
}

static SHARED_WITH: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\bshared with\b)"));
static ITS_SHARED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(?i-u:It)['’](?i-u:s shared with)(?-u:\b)"));
static OUTSIDE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\boutside your organization\b)"));
static NOT_CONFIRMED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(?i-u:share status couldn)['’](?i-u:t be confirmed)(?-u:\b)"));
static UNCONFIRMED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\bshare status unconfirmed\b)"));
static SOMEONE_ELSE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?-u:\b)(?i-u:someone else)['’](?i-u:s artifact)(?-u:\b)"));
static OWNERSHIP: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"(?i-u:\[ownership:)[{JS_SPACE}]*(?i-u:(?:someone else's|unconfirmed)\])")));
static OWNERSHIP_UNCONFIRMED: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"(?i-u:\[ownership:)[{JS_SPACE}]*(?i-u:unconfirmed\])")));
static SHARED_UNKNOWN: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"(?i-u:\[shared:)[{JS_SPACE}]*(?i-u:unknown\])")));
static SHARED_TAG: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"(?i-u:\[shared:)([{JS_SPACE}]*)")));
static STAYS_PRIVATE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\bIt stays private to you until you share it\.)"));
static OWNER_WORD: LazyLock<Regex> = LazyLock::new(|| pattern(r"\A(?i-u:owner)(?-u:\b)"));

/// `/\[shared:\s*(?!owner\b)[^\]]+\]/i`, which the regex engine here can't say. The run of white space may give back what it took,
/// so "[shared: owner]" (with a space) is a match and "[shared:owner]" is not.
fn shared_with_someone_else(text: &str) -> bool {
    SHARED_TAG.captures_iter(text).any(|found| {
        let end = found.get(0).map_or(0, |whole| whole.end());
        let rest = &text[end..];
        let Some(close) = rest.find(']') else { return false };
        // White space that is given back is not "owner", and is at least one character before the bracket.
        if found.get(1).is_some_and(|spaces| !spaces.as_str().is_empty()) {
            return true;
        }
        close > 0 && !OWNER_WORD.is_match(rest)
    })
}

/// Whether a permission request says the artifact it would overwrite is private, shared, or not known: "private", "shared" or "unknown".
pub fn parse_update_visibility_prompt(request: &Value) -> &'static str {
    let text = ["decision_reason", "description"]
        .iter()
        .filter_map(|key| request.at(key).as_str())
        .filter(|text| !js::trim(text).is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if text.is_empty() {
        return "unknown";
    }
    let sharing = ITS_SHARED.is_match(&text)
        || SHARED_WITH.is_match(&text)
        || shared_with_someone_else(&text)
        || OUTSIDE.is_match(&text)
        || NOT_CONFIRMED.is_match(&text)
        || UNCONFIRMED.is_match(&text)
        || SOMEONE_ELSE.is_match(&text)
        || OWNERSHIP.is_match(&text);
    if sharing {
        if NOT_CONFIRMED.is_match(&text) || UNCONFIRMED.is_match(&text) || SHARED_UNKNOWN.is_match(&text) || OWNERSHIP_UNCONFIRMED.is_match(&text) {
            return "unknown";
        }
        return "shared";
    }
    if STAYS_PRIVATE.is_match(&text) {
        return "private";
    }
    "unknown"
}

static IS_SHARED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\bThis artifact is shared\b)"));
static AGENT_OWNED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\bThis artifact belongs to an agent rather than a person\b)"));
static IS_PRIVATE: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:\bThis artifact is private\b)"));

/// What the tool's answer to a publish says of the artifact: "private", "shared" or "unknown".
pub fn parse_publish_visibility_result(tool_results: &[&str], fallback: Option<&str>) -> &'static str {
    let combined = combine(tool_results, fallback);
    if combined.is_empty() {
        return "unknown";
    }
    if IS_SHARED.is_match(&combined) || AGENT_OWNED.is_match(&combined) || OUTSIDE.is_match(&combined) {
        return "shared";
    }
    if IS_PRIVATE.is_match(&combined) { "private" } else { "unknown" }
}

static ANCHOR: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r#"(?-u:\b)id[{JS_SPACE}]*=[{JS_SPACE}]*["']([A-Za-z][A-Za-z0-9_.:-]{{0,79}})["']"#)));

/// The `#id` anchors of a page, at most 64, each once.
pub fn extract_anchors(html: &Value) -> Vec<String> {
    let Some(html) = html.as_str() else { return Vec::new() };
    let mut anchors: Vec<String> = Vec::new();
    for found in ANCHOR.captures_iter(html) {
        let anchor = format!("#{}", &found[1]);
        if !anchors.contains(&anchor) {
            anchors.push(anchor);
            if anchors.len() >= 64 {
                break;
            }
        }
    }
    anchors
}

/// The answer to a list as the bot is told it.
pub fn listing(items: Vec<Value>) -> Value {
    json!({"action": "list", "count": items.len(), "artifacts": items})
}

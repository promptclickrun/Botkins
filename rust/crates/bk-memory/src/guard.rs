//! The guard of personal continuity: what may be kept about a person and what may not (secrets,
//! hidden characters, sensitive facts, instructions to a model), where a fact came from, and what an
//! entry of the store must look like. Follows `continuity-guard.mjs`; the audience rules at its top
//! are in `bk_core::people`.

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Json, JsonMut, Map, Value, js, json, json::number};
use hmac::{Hmac, KeyInit, Mac};
use regex::Regex as Plain;
use sha2::{Digest, Sha256};

use crate::{
    ground::Ground,
    hill::{self, bot_written, fold},
    jsre::{Regex, re, test},
    patterns::{CARD_CANDIDATE, FEED_SENSITIVE, INJECTION, SECRET_AND_ID, SECRET_PATTERNS, SENSITIVE},
};

pub const FEED_BRIEF_MAX: usize = 2000;
pub const PROVENANCE_RATIONALE_MAX: usize = 400;
pub const PROVENANCE_EVIDENCE_MAX: usize = 8;
pub const OWNER_SCOPE: &str = "@owner";
pub const ENTRY_MAX: usize = 600;
pub const SENSITIVE_CONFIDENCE_MIN: f64 = 0.9;

pub const IMPORT_PROVIDERS: [&str; 6] = ["summary", "chatgpt", "claude", "gemini", "mail", "calendar"];
pub const LEGACY_FILES: [&str; 5] = ["MEMORY.md", "USER.md", "AGENTS.md", "IDENTITY.md", "proactive.instructions"];
pub const VALID_KINDS: [&str; 18] = [
    "world",
    "experience",
    "opinion",
    "rule",
    "reflection",
    "episode",
    "person",
    "group",
    "friction",
    "boundary",
    "value",
    "repair",
    "progress",
    "goal-lead",
    "rationale",
    "evidence",
    "skill-evidence",
    "trace",
];
pub const BANK_KINDS: [&str; 5] = ["world", "experience", "opinion", "rule", "reflection"];
const VALID_TOMBSTONE_REASONS: [&str; 5] = ["forget", "aged", "merged", "undone", "erased"];
const OWNER_STORE_FILES: [&str; 8] =
    ["MEMORY.md", "USER.md", "proactive.instructions", "SYNTHESIS.md", "PROACTIVE_PREFERENCES.md", "TOOLS.md", "feed-taste.md", "voice-context.md"];

/// The hard caps of the stores (§3.2).
pub mod caps {
    pub const MEMORY_CHARS: usize = 24_000;
    pub const MEMORY_LINE_CHARS: usize = 600;
    pub const DAILY_BYTES: usize = 64 * 1024;
    pub const DAILY_ENTRIES: usize = 400;
    pub const BANK_BYTES: usize = 1024 * 1024;
    pub const BANK_ENTRIES: usize = 2_000;
    pub const BANK_REFLECTION_ENTRIES: usize = 500;
    pub const PEOPLE_COUNT: usize = 500;
    pub const PEOPLE_INDEX_BYTES: usize = 128 * 1024;
    pub const PERSON_ENTRIES: usize = 200;
    pub const PERSON_BYTES: usize = 64 * 1024;
    pub const GROUPS_COUNT: usize = 100;
    pub const GROUPS_INDEX_BYTES: usize = 128 * 1024;
    pub const GROUP_ENTRIES: usize = 200;
    pub const GROUP_BYTES: usize = 64 * 1024;
    pub const DOMAIN_DIGEST_BYTES: usize = 1_024;
    pub const DOMAIN_VIEW_BYTES: usize = 4 * 1024;
    pub const DREAM_BYTES: usize = 8 * 1024;
    pub const DREAM_NIGHTS: usize = 30;
    pub const SYNTHESIS_BYTES: usize = 2_048;
    pub const ALIGNMENT_STATE_BYTES: usize = 32 * 1024;
    pub const REPAIRS_OPEN: usize = 200;
    pub const REPAIRS_BYTES: usize = 64 * 1024;
    pub const VOICE_DIGEST_BYTES: usize = 6 * 1024;
    pub const GOAL_MD_BYTES: usize = 16 * 1024;
    pub const GOAL_PROGRESS_ENTRIES: usize = 500;
    pub const GOAL_PROGRESS_BYTES: usize = 256 * 1024;
    pub const GOAL_BRIEF_BYTES: usize = 16 * 1024;
    pub const GOAL_NOTES_BYTES: usize = 256 * 1024;
    pub const GOAL_STUDY_BYTES: usize = 16 * 1024;
    pub const STAGING_RUN_BYTES: usize = 4 * 1024 * 1024;
    pub const LEDGER_BYTES: usize = 1024 * 1024;
    pub const STATE_BYTES: usize = 256 * 1024;
    pub const TRACES_BYTES: usize = 1024 * 1024;
    pub const FEED_TASTE_BYTES: usize = 1_024;
    pub const GOAL_LEADS_ENTRIES: usize = 200;
    pub const GOAL_LEADS_BYTES: usize = 128 * 1024;
}

pub const SENSITIVE_KINDS: [&str; 10] =
    ["health", "finances", "sexual_orientation", "religion", "political_views", "ethnicity", "immigration", "legal", "children", "precise_location"];

static CHILD_RELATION: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(child|children|kid|kids|son|daughter|toddler|baby|infant|minor|stepchild|stepson|stepdaughter|grandchild|grandson|granddaughter|nephew|niece)\b",
        "i",
    )
});
/// Has the largest of the patterns here ready ([`crate::patterns::ready`]).
pub(crate) fn ready() {
    LazyLock::force(&HIDDEN);
}

static HIDDEN: LazyLock<Plain> = LazyLock::new(|| Plain::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]").expect("a fixed pattern"));
static ENTRY_ID: LazyLock<Plain> = LazyLock::new(|| Plain::new(r"^(?:mem|day|ppl|grp|rep|gol|card|skl|trc)_[A-Za-z0-9_-]{4,64}$").expect("a fixed pattern"));
static BY: LazyLock<Plain> = LazyLock::new(|| Plain::new(r"^(?:owner|bot|import|migration|upkeep:[a-z0-9][a-z0-9-]{0,63})$").expect("a fixed pattern"));
static BOT_ID: LazyLock<Plain> = LazyLock::new(|| Plain::new(r"^[0-9A-Za-z_-]{1,80}$").expect("a fixed pattern"));
static SLUG: LazyLock<Plain> = LazyLock::new(|| Plain::new(r"^[a-z0-9][a-z0-9-]{0,79}$").expect("a fixed pattern"));
static DOMAIN: LazyLock<Plain> = LazyLock::new(|| Plain::new(r"^[a-z][a-z0-9-]{0,31}$").expect("a fixed pattern"));
static HASH: LazyLock<Plain> = LazyLock::new(|| Plain::new(r"(?i)^[a-f0-9]{16,128}$").expect("a fixed pattern"));
static URL_FIND: LazyLock<Regex> = LazyLock::new(|| re(r#"\bhttps?://[^\s"'<>()\[\]{}]+"#, "gi"));

/// Whether a text is an id of a bot (`^[\w-]{1,80}$`).
pub fn is_bot_id(id: &str) -> bool {
    BOT_ID.is_match(id)
}

/// Whether a text is an id of an entry.
pub fn is_entry_id(id: &str) -> bool {
    ENTRY_ID.is_match(id)
}

/// Whether a text is the actor of a write (`owner`, `bot`, `import`, `migration`, `upkeep:…`).
pub fn is_by(by: &str) -> bool {
    BY.is_match(by)
}

pub fn is_slug(slug: &str) -> bool {
    SLUG.is_match(slug)
}

/// Whether the text has a hidden or control character in it.
pub fn has_hidden(text: &str) -> bool {
    HIDDEN.is_match(text)
}

fn is_hidden_unit(c: char, multiline: bool) -> bool {
    let controls = if multiline { matches!(c, '\u{0}'..='\u{8}' | '\u{B}' | '\u{C}' | '\u{E}'..='\u{1F}') } else { matches!(c, '\u{0}'..='\u{1F}') };
    controls
        || matches!(c, '\u{7F}'..='\u{9F}' | '\u{AD}' | '\u{61C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
}

/// The text without hidden characters; one line of words, or with its own lines when `multiline`.
pub fn strip_hidden(text: &str, multiline: bool) -> String {
    let kept: String = text.chars().filter(|c| !is_hidden_unit(*c, multiline)).collect();
    if multiline {
        kept.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        let mut out = String::with_capacity(kept.len());
        let mut spaced = false;
        for c in kept.chars() {
            if js::is_space(c) {
                if !spaced {
                    out.push(' ');
                }
                spaced = true;
            } else {
                spaced = false;
                out.push(c);
            }
        }
        out
    }
}

/// Clears hidden characters and credentials from a text. `secrets` are the host's saved secrets.
pub fn scrub_text(text: &str, multiline: bool, secrets: &[&str]) -> String {
    let mut out = strip_hidden(text, multiline);
    if out.is_empty() {
        return String::new();
    }
    if !secrets.is_empty() {
        out = bk_credentials::credentials::scrub_text(&out, secrets);
    }
    for (pattern, replacement) in SECRET_PATTERNS.iter() {
        out = pattern.replace_all(&out, replacement).into_owned();
    }
    js::trim(&out).to_owned()
}

/// `String(value ?? "")`.
fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `Number(raw[key])`: NaN when the field is not there.
fn number_of(raw: &Value, key: &str) -> f64 {
    raw.get(key).map_or(f64::NAN, js::to_number)
}

fn is_integer(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0
}

/// Whether the text names something sensitive: the keywords of the feed.
pub fn is_sensitive_text(text: &str) -> bool {
    if js::trim(text).is_empty() {
        return false;
    }
    let cleaned = strip_hidden(text, true);
    FEED_SENSITIVE.iter().any(|pattern| test(pattern, &cleaned))
}

/// A text for the feed: scrubbed, and cut at 2000.
pub fn sanitize_feed_brief_text(text: &str, secrets: &[&str]) -> String {
    let cleaned = scrub_text(text, true, secrets);
    if js::len(&cleaned) <= FEED_BRIEF_MAX { cleaned } else { js::trim_end(js::head(&cleaned, FEED_BRIEF_MAX)).to_owned() }
}

// ── Addresses ──

const DIRECT_URL_FETCH_TOOLS: [&str; 16] = [
    "web_fetch",
    "webfetch",
    "fetch",
    "fetch_url",
    "http_get",
    "http_request",
    "https_get",
    "https_header",
    "https_form",
    "bearer_get",
    "browse",
    "browser_open",
    "browser_navigate",
    "firecrawl_scrape",
    "firecrawl_crawl",
    "tavily_extract",
];
const OUTPUT_ONLY_FETCH_TOOLS: [&str; 9] =
    ["web_search", "websearch", "search_web", "bing_search", "google_search", "exa_search", "exa_get_contents", "brave_web_search", "tavily_search"];
const OUTPUT_ONLY_MORE: [&str; 2] = ["browser_snapshot", "browser_tabs"];

fn bare_tool_name(raw: &str) -> String {
    let lower = js::trim(raw).to_lowercase();
    if lower.is_empty() {
        return String::new();
    }
    let after_double = if lower.contains("__") { lower.rsplit("__").next().unwrap_or("") } else { lower.as_str() };
    after_double.rsplit('/').next().unwrap_or("").to_owned()
}

fn is_output_only(bare: &str) -> bool {
    OUTPUT_ONLY_FETCH_TOOLS.contains(&bare) || OUTPUT_ONLY_MORE.contains(&bare)
}

/// Whether a tool fetches or searches the web.
pub fn is_url_fetch_tool(name: &str) -> bool {
    let bare = bare_tool_name(name);
    DIRECT_URL_FETCH_TOOLS.contains(&bare.as_str()) || is_output_only(&bare)
}

/// An address found in text, without the marks of a sentence at its end, when it is a plain web
/// address (no sign-in in it).
pub fn clean_matched_url(raw: &str) -> Option<String> {
    let mut url = js::trim(raw);
    while url.chars().last().is_some_and(|c| matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | ')' | '\'' | '"' | ']')) {
        url = &url[..url.len() - url.chars().last().map_or(0, char::len_utf8)];
    }
    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some_and(|password| !password.is_empty()) {
        return None;
    }
    Some(url.to_owned())
}

/// The web addresses of a tool's input that it fetches, added to `out`.
pub fn extract_direct_fetch_arg_urls(name: &str, input: &Value, out: &mut Vec<String>) {
    let bare = bare_tool_name(name);
    if !DIRECT_URL_FETCH_TOOLS.contains(&bare.as_str()) || input.is_null() {
        return;
    }
    let mut parsed: Option<Value> = None;
    match input {
        Value::Object(_) => parsed = Some(input.clone()),
        Value::String(text) => {
            let trimmed = js::trim(text);
            if trimmed.starts_with('{') {
                match serde_json::from_str::<Value>(trimmed) {
                    Ok(value @ Value::Object(_)) => parsed = Some(value),
                    Ok(_) => {}
                    Err(_) => {
                        // A truncated preview: only an explicit "url" field is taken.
                        static EXPLICIT: LazyLock<Regex> = LazyLock::new(|| re(r#""url"\s*:\s*"(https?://[^"]+)""#, "i"));
                        if let Some(found) = EXPLICIT.captures(trimmed)
                            && let Some(url) = found.get(1).and_then(clean_matched_url)
                        {
                            push_unique(out, url);
                        }
                    }
                }
            }
        }
        _ => {}
    }
    let Some(object) = parsed else { return };
    if let Some(url) = object.text("url").and_then(clean_matched_url) {
        push_unique(out, url);
    }
    for candidate in object.list("urls") {
        if let Some(url) = candidate.as_str().and_then(clean_matched_url) {
            push_unique(out, url);
        }
    }
}

fn push_unique(out: &mut Vec<String>, url: String) {
    if !out.contains(&url) {
        out.push(url);
    }
}

/// Every web address in a value, to a depth of six.
pub fn extract_urls(value: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 6 {
        return;
    }
    match value {
        Value::String(text) => {
            for found in URL_FIND.find_all(text) {
                if let Some(url) = clean_matched_url(found) {
                    push_unique(out, url);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| extract_urls(item, out, depth + 1)),
        Value::Object(fields) => fields.values().for_each(|field| extract_urls(field, out, depth + 1)),
        _ => {}
    }
}

/// The addresses a run fetched: `extra`, the run's own list, and what its finished fetch tools took
/// and gave.
pub fn collect_run_fetched_urls(run: &Value, extra: &[&str]) -> Vec<String> {
    let mut urls = Vec::new();
    for raw in extra {
        if let Some(url) = clean_matched_url(raw) {
            push_unique(&mut urls, url);
        }
    }
    for raw in run.list("fetchedUrls") {
        if let Some(url) = raw.as_str().and_then(clean_matched_url) {
            push_unique(&mut urls, url);
        }
    }
    for step in run.list("steps") {
        if step.text("status") != Some("Done") {
            continue;
        }
        let name = step.text("name").unwrap_or_default();
        let bare = bare_tool_name(name);
        if bare.is_empty() {
            continue;
        }
        if DIRECT_URL_FETCH_TOOLS.contains(&bare.as_str()) {
            extract_direct_fetch_arg_urls(name, step.at("input"), &mut urls);
            extract_urls(step.at("output"), &mut urls, 0);
        } else if is_output_only(&bare) {
            extract_urls(step.at("output"), &mut urls, 0);
        }
    }
    urls
}

fn is_owner_store_file(file: &str) -> bool {
    let trimmed = js::trim(file);
    if trimmed.is_empty() {
        return true;
    }
    let base = trimmed.rsplit(['\\', '/']).next().unwrap_or(trimmed);
    if OWNER_STORE_FILES.contains(&base) {
        return true;
    }
    let lower = trimmed.to_lowercase();
    lower.starts_with("memory/") || lower.starts_with("memory\\") || lower.contains("/memory/") || lower.contains("\\memory\\")
}

fn short_field(value: &Value, max: usize, secrets: &[&str]) -> String {
    let cleaned = scrub_text(&text_of(value), false, secrets);
    js::head(&cleaned, max).to_owned()
}

/// What to know when a source is checked.
#[derive(Default)]
pub struct SourceRules<'a> {
    /// The web addresses a run fetched: the only ones a tool source may keep.
    pub fetched_urls: HashSet<String>,
    /// A member's entries may only come from chats they can read.
    pub is_member: bool,
    pub can_access_chat: Option<&'a dyn Fn(&str) -> bool>,
    pub secrets: Vec<String>,
}

impl SourceRules<'_> {
    fn secrets(&self) -> Vec<&str> {
        self.secrets.iter().map(String::as_str).collect()
    }
}

/// Checks and cleans one source of a card's evidence. Nothing when it must not be kept.
pub fn normalize_provenance_source(raw: &Value, rules: &SourceRules) -> Option<Value> {
    if !raw.is_object() {
        return None;
    }
    let secrets = rules.secrets();
    let kind = raw.text("type").map(js::trim).unwrap_or_default();
    match kind {
        "chat" => {
            let chat_id = short_field(raw.at("chatId"), 120, &secrets);
            let bot_id = short_field(raw.at("botId"), 80, &secrets);
            let message = number_of(raw, "message");
            let message_time = number_of(raw, "messageTime");
            if chat_id.is_empty() || bot_id.is_empty() || !is_integer(message) || message < 0.0 || !message_time.is_finite() || message_time <= 0.0 {
                return None;
            }
            if is_sensitive_text(&chat_id) || is_sensitive_text(&bot_id) {
                return None;
            }
            if rules.is_member && !rules.can_access_chat.is_some_and(|can| can(&chat_id)) {
                return None;
            }
            let run_id = if raw.at("runId").is_string() { short_field(raw.at("runId"), 120, &secrets) } else { String::new() };
            if !run_id.is_empty() && is_sensitive_text(&run_id) {
                return None;
            }
            let mut out = json::json!({"type": "chat", "chatId": chat_id, "message": number(message), "messageTime": number(message_time), "botId": bot_id});
            if !run_id.is_empty() {
                out.put("runId", run_id);
            }
            Some(out)
        }
        "tool" => {
            let tool = short_field(raw.at("tool"), 120, &secrets);
            let evidence_id = short_field(raw.at("evidenceId"), 160, &secrets);
            let at = number_of(raw, "at");
            if tool.is_empty() || evidence_id.is_empty() || !at.is_finite() || at <= 0.0 {
                return None;
            }
            if is_sensitive_text(&tool) || is_sensitive_text(&evidence_id) {
                return None;
            }
            let mut url = None;
            if let Some(text) = raw.text("url").filter(|text| !js::trim(text).is_empty())
                && let Some(candidate) = clean_matched_url(text)
                && rules.fetched_urls.contains(&candidate)
                && !is_sensitive_text(&candidate)
            {
                url = Some(candidate);
            }
            let mut out = json::json!({"type": "tool", "tool": tool, "evidenceId": evidence_id, "at": number(at)});
            if let Some(url) = url {
                out.put("url", url);
            }
            Some(out)
        }
        "import" => {
            if rules.is_member {
                return None;
            }
            let import_id = short_field(raw.at("importId"), 120, &secrets);
            let provider = raw.text("provider").map(js::trim).unwrap_or_default();
            if import_id.is_empty() || !IMPORT_PROVIDERS.contains(&provider) {
                return None;
            }
            if is_sensitive_text(&import_id) {
                return None;
            }
            let file = raw.text("file").filter(|file| !js::trim(file).is_empty()).map(|file| short_field(&Value::from(file), 200, &secrets));
            if file.as_deref().is_some_and(|file| !file.is_empty() && is_sensitive_text(file)) {
                return None;
            }
            let line = (!raw.at("line").is_null()).then(|| number_of(raw, "line")).filter(|line| is_integer(*line) && *line > 0.0);
            let mut out = json::json!({"type": "import", "importId": import_id, "provider": provider});
            if let Some(file) = file.filter(|file| !file.is_empty()) {
                out.put("file", file);
            }
            if let Some(line) = line {
                out.put("line", number(line));
            }
            Some(out)
        }
        "legacy" => {
            let file = raw.text("file").map(js::trim).unwrap_or_default();
            let line = number_of(raw, "line");
            let bot_id = short_field(raw.at("botId"), 80, &secrets);
            if !LEGACY_FILES.contains(&file) || !is_integer(line) || line <= 0.0 || bot_id.is_empty() {
                return None;
            }
            if rules.is_member && is_owner_store_file(file) {
                return None;
            }
            if is_sensitive_text(&bot_id) {
                return None;
            }
            Some(json::json!({"type": "legacy", "file": file, "line": number(line), "botId": bot_id}))
        }
        "derived" => {
            if rules.is_member {
                return None;
            }
            let from_list = raw.get("from")?.as_array()?;
            let mut from: Vec<String> = Vec::new();
            for id in from_list {
                let cleaned = short_field(id, 160, &secrets);
                if cleaned.is_empty() || is_sensitive_text(&cleaned) {
                    continue;
                }
                if !from.contains(&cleaned) {
                    from.push(cleaned);
                }
                if from.len() >= 8 {
                    break;
                }
            }
            if from.is_empty() {
                return None;
            }
            Some(json::json!({"type": "derived", "from": from}))
        }
        _ => None,
    }
}

/// Cleans a card's provenance `{ rationale, evidence }`. Nothing when it is empty or its rationale
/// holds something sensitive.
pub fn sanitize_provenance(raw: &Value, rules: &SourceRules) -> Option<Value> {
    if !raw.is_object() {
        return None;
    }
    let secrets = rules.secrets();
    let raw_rationale = raw.text("rationale").unwrap_or_default();
    if is_sensitive_text(raw_rationale) {
        return None;
    }
    let rationale = js::trim(js::head(&scrub_text(raw_rationale, false, &secrets), PROVENANCE_RATIONALE_MAX)).to_owned();
    if rationale.is_empty() || is_sensitive_text(&rationale) {
        return None;
    }
    let mut evidence: Vec<Value> = Vec::new();
    let mut seen = HashSet::new();
    for entry in raw.list("evidence") {
        let Some(normalized) = normalize_provenance_source(entry, rules) else { continue };
        if !seen.insert(js::stringify(&normalized)) {
            continue;
        }
        evidence.push(normalized);
        if evidence.len() >= PROVENANCE_EVIDENCE_MAX {
            break;
        }
    }
    Some(json::json!({"rationale": rationale, "evidence": evidence}))
}

/// The longest start of a text that is at most this many bytes of UTF-8, without trailing white space.
pub fn truncate_utf8_bytes(text: &str, max_bytes: i64) -> String {
    if max_bytes <= 0 {
        return String::new();
    }
    let max = max_bytes as usize;
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    js::trim_end(&text[..end]).to_owned()
}

/// Whether a relation is a child's (or the flag says so).
pub fn is_child_relation(relation: Option<&str>, is_child_flag: bool) -> bool {
    if is_child_flag {
        return true;
    }
    relation.map(js::trim).is_some_and(|relation| !relation.is_empty() && test(&CHILD_RELATION, relation))
}

/// The text as erase checks and deduplication compare it.
pub fn normalize_continuity_text(text: &str) -> String {
    let stripped = if (text.starts_with("- ") || text.starts_with("* ")) || (text.starts_with(['-', '*']) && text[1..].starts_with(js::is_space)) {
        js::trim_start(&text[1..])
    } else {
        text
    };
    fold(stripped)
}

/// A hash of the normalised text, keyed by the host when there is a key.
pub fn continuity_text_hash(text: &str, host_key: &str) -> String {
    let norm = normalize_continuity_text(text);
    let digest = if host_key.is_empty() {
        Sha256::digest(norm.as_bytes()).to_vec()
    } else {
        let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(host_key.as_bytes()).unwrap_or_else(|_| unreachable!("a key of any length"));
        mac.update(norm.as_bytes());
        mac.finalize().into_bytes().to_vec()
    };
    hex(&digest)
}

/// Bytes as lower-case hex.
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// The hash of a text, in hex.
pub fn sha256_hex(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

// ── Secrets, government ids, cards and accounts ──

fn luhn_valid(digits: &str) -> bool {
    let mut sum = 0;
    let mut alt = false;
    for c in digits.bytes().rev() {
        let mut n = u32::from(c - b'0');
        if alt {
            n *= 2;
            if n > 9 {
                n -= 9;
            }
        }
        sum += n;
        alt = !alt;
    }
    sum % 10 == 0
}

fn matches_secret_patterns(text: &str) -> bool {
    !text.is_empty() && SECRET_PATTERNS.iter().any(|(pattern, _)| test(pattern, text))
}

/// Why a text holds a credential, secret, government id, card or account number, or nothing.
pub fn find_secret_or_id(text: &str) -> Option<&'static str> {
    if text.is_empty() {
        return None;
    }
    if hill::scrub(text) != text || matches_secret_patterns(text) {
        return Some("credential");
    }
    for (kind, pattern) in SECRET_AND_ID.iter() {
        if test(pattern, text) {
            return Some(kind);
        }
    }
    for found in CARD_CANDIDATE.find_all(text) {
        let digits: String = found.chars().filter(char::is_ascii_digit).collect();
        if (13..=19).contains(&digits.len()) && luhn_valid(&digits) {
            return Some("payment-card");
        }
    }
    None
}

static PEM_BLOCK: LazyLock<Regex> = LazyLock::new(|| re(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----", "g"));
static PEM_OPEN: LazyLock<Regex> = LazyLock::new(|| re(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$", "g"));
static MANY_BLANKS: LazyLock<Regex> = LazyLock::new(|| re(r"\n{3,}", "g"));

/// Raw import text with every line dropped that holds a secret, an id or something sensitive.
pub fn sanitize_outbound_import_text(text: &str) -> String {
    let stripped = strip_hidden(text, true);
    if stripped.is_empty() {
        return String::new();
    }
    let without_pem = PEM_BLOCK.replace_all(&stripped, "").into_owned();
    let without_pem = PEM_OPEN.replace_all(&without_pem, "").into_owned();
    let mut safe: Vec<String> = Vec::new();
    for raw_line in without_pem.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)) {
        if js::trim(raw_line).is_empty() {
            safe.push(String::new());
            continue;
        }
        let scrubbed = scrub_text(raw_line, false, &[]);
        if find_secret_or_id(raw_line).is_some() || find_secret_or_id(&scrubbed).is_some() {
            continue;
        }
        if detect_sensitive_kind(raw_line, &Value::Null).sensitive || detect_sensitive_kind(&scrubbed, &Value::Null).sensitive {
            continue;
        }
        safe.push(scrubbed);
    }
    let joined = safe.join("\n");
    let joined = js::trim(&MANY_BLANKS.replace_all(&joined, "\n\n")).to_owned();
    if joined.is_empty() || find_secret_or_id(&joined).is_some() || detect_sensitive_kind(&joined, &Value::Null).sensitive {
        return String::new();
    }
    joined
}

// ── Sensitive facts ──

/// Whether a text holds a precise place: coordinates, a street or home address, a live location.
pub fn is_precise_location_text(text: &str) -> bool {
    if js::trim(text).is_empty() {
        return false;
    }
    SENSITIVE.iter().find(|(name, _)| *name == "precise_location").is_some_and(|(_, pattern)| test(pattern, text))
}

/// The text without the lines that hold a precise place.
pub fn strip_precise_location_lines(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let lines: Vec<&str> = split_lines(text);
    let kept: Vec<&str> = lines.iter().copied().filter(|line| !is_precise_location_text(line)).collect();
    if kept.len() == lines.len() {
        return text.to_owned();
    }
    js::trim(&MANY_BLANKS.replace_all(&kept.join("\n"), "\n\n")).to_owned()
}

/// `text.split(/\r?\n/)`.
pub fn split_lines(text: &str) -> Vec<&str> {
    text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect()
}

/// What the fail-closed classifier found.
#[derive(Clone, Debug, PartialEq)]
pub struct Sensitivity {
    pub sensitive: bool,
    pub sensitivity: &'static str,
    pub categories: Vec<String>,
}

/// Sensitive if the keywords say so, or if whoever wrote the text labelled it so (`meta`:
/// `domain`, `sensitiveKind`, `sensitivity`, `sensitive`).
pub fn detect_sensitive_kind(text: &str, meta: &Value) -> Sensitivity {
    let mut categories: Vec<String> = Vec::new();
    let mut add = |category: &str| {
        if !categories.iter().any(|known| known == category) {
            categories.push(category.to_owned());
        }
    };
    for (category, pattern) in SENSITIVE.iter() {
        if test(pattern, text) {
            add(category);
        }
    }
    match meta.text("domain") {
        Some("health") => add("health"),
        Some("finance") => add("finances"),
        _ => {}
    }
    let kind = meta.at("sensitiveKind");
    if let Some(kind) = kind.as_str().map(js::trim).filter(|kind| !kind.is_empty()) {
        add(kind);
    }
    let declared = meta.text("sensitivity") == Some("sensitive") || meta.yes("sensitive") || json::truthy(kind);
    let sensitive = declared || !categories.is_empty();
    Sensitivity { sensitive, sensitivity: if sensitive { "sensitive" } else { "normal" }, categories }
}

// ── Instructions to a model ──

/// Why a text has hidden characters or instructions for a model in it, or nothing.
pub fn find_instruction_injection(text: &str, single_line: bool) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    let hidden_input: String = if single_line { text.to_owned() } else { text.chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect() };
    if has_hidden(&hidden_input) {
        return Some("hidden-characters".into());
    }
    INJECTION.iter().find(|(_, pattern)| test(pattern, text)).map(|(kind, _)| format!("injection:{kind}"))
}

// ── Sources ──

/// Why a `chat` source can't be used, or the chat and message it names.
pub struct ChatSource<'a> {
    pub chat: &'a bk_state::Chat,
    pub message: &'a bk_state::Message,
    pub index: usize,
}

/// Whether a person is the only one in an ordinary chat they started.
pub fn is_private_chat_of(ground: &dyn Ground, chat: &bk_state::Chat, person: &str) -> bool {
    if person.is_empty() || chat.field("createdBy").as_str().filter(|by| !by.is_empty()).unwrap_or("owner") != person {
        return false;
    }
    // A guest wrote here once: nothing learns from it.
    if ["channel", "temporary", "helper", "panelId", "hostDispatch", "subagent", "hadGuest"].iter().any(|key| json::truthy(&chat.field(key))) {
        return false;
    }
    ground.chat_people(chat).is_some_and(|people| people.created_by == person && people.invited.is_empty())
}

/// Whether only the owner reads a chat (§6.1).
pub fn is_owner_only_chat(ground: &dyn Ground, chat: &bk_state::Chat) -> bool {
    is_private_chat_of(ground, chat, "owner")
}

const BOT_WRITTEN_REASONS: [&str; 13] =
    ["none", "own", "temporary", "helper", "panel", "proactive", "reaction", "routine", "task", "workflow", "channel", "bot", "member"];

/// Finds the message a `chat` source names and checks that it is a line of the owner's own, in a
/// chat only they read (§4.2).
pub fn resolve_chat_source<'a>(ground: &'a dyn Ground, source: &Value) -> Result<ChatSource<'a>, String> {
    if source.text("type") != Some("chat") {
        return Err("invalid-chat-source".into());
    }
    let Some(chat_id) = source.filled("chatId") else { return Err("missing-chat-id".into()) };
    let message_at = source.at("message");
    let Some(message_index) = integer_value(message_at).filter(|index| *index >= 0) else { return Err("invalid-message-index".into()) };
    if !source.text("botId").is_some_and(is_bot_id) {
        return Err("invalid-bot-id".into());
    }
    let Some(chat) = ground.chat(chat_id) else { return Err("chat-not-found".into()) };
    if !is_owner_only_chat(ground, chat) {
        return Err("not-owner-only-chat".into());
    }
    let mut index = message_index as usize;
    let mut message = chat.messages.get(index);
    match source.get("messageTime") {
        Some(time) => {
            let Some(time) = time.as_f64().filter(|time| time.is_finite()) else { return Err("invalid-message-time".into()) };
            let matches = |message: &bk_state::Message| message.time.is_some_and(|at| at as f64 == time);
            if !message.is_some_and(matches) {
                match chat.messages.iter().position(matches) {
                    Some(found) => {
                        index = found;
                        message = chat.messages.get(found);
                    }
                    None => return Err("source-no-longer-in-chat".into()),
                }
            }
        }
        None => {
            if message.is_none() {
                return Err("message-out-of-range".into());
            }
        }
    }
    let Some(message) = message else { return Err("source-no-longer-in-chat".into()) };
    if message.role != "user" {
        return Err("source-not-user-message".into());
    }
    if message.extra.at("author").filled("memberId").is_some_and(|member| member != "owner") {
        return Err("source-member-authored".into());
    }
    let run_id = message.run_id.as_deref().filter(|id| !id.is_empty()).or_else(|| source.filled("runId"));
    let found = run_id.and_then(|id| ground.run(id));
    let stand_in;
    let run = match found {
        Some(run) => run,
        None => {
            stand_in = bk_state::Run { id: run_id.unwrap_or("archived").to_owned(), ..bk_state::Run::default() };
            &stand_in
        }
    };
    let why = bot_written(Some(chat), Some(run), Some(message), run.extra.at("recovery").truthy("proactiveCheck"));
    if let Some(why) = why {
        return Err(if BOT_WRITTEN_REASONS.contains(&why) { format!("source-bot-written:{why}") } else { "source-bot-written".into() });
    }
    Ok(ChatSource { chat, message, index })
}

/// `Number.isInteger(value)` for a JSON value that is a number.
fn integer_value(value: &Value) -> Option<i64> {
    value.as_f64().filter(|number| is_integer(*number)).map(|number| number as i64)
}

/// What a source may be checked against.
#[derive(Default)]
pub struct SourceOptions<'a> {
    /// The entries a `derived` source may name.
    pub known_entry_ids: Option<&'a dyn Fn(&str) -> bool>,
    pub allow_tool_source: bool,
    /// The actor of the write: only a migration may write a legacy source.
    pub by: Option<&'a Value>,
}

/// Checks an entry's `source` (§4.2, §6.1, §6.4).
pub fn validate_source(ground: Option<&dyn Ground>, source: &Value, options: &SourceOptions) -> Result<(), String> {
    if !source.is_object() {
        return Err("missing-source".into());
    }
    match source.at("type").as_str() {
        Some("chat") => {
            let Some(ground) = ground else { return Err("missing-workspace-for-chat-source".into()) };
            resolve_chat_source(ground, source).map(|_| ())
        }
        Some("import") => {
            let Some(import_id) = source.text("importId").filter(|id| !js::trim(id).is_empty() && js::len(id) <= 128) else {
                return Err("invalid-import-id".into());
            };
            if has_hidden(import_id) {
                return Err("invalid-import-id".into());
            }
            if !source.text("provider").is_some_and(|provider| IMPORT_PROVIDERS.contains(&provider)) {
                return Err("invalid-import-provider".into());
            }
            if let Some(file) = source.get("file") {
                let Some(file) = file.as_str().filter(|file| !js::trim(file).is_empty() && js::len(file) <= 260) else {
                    return Err("invalid-import-file".into());
                };
                if has_hidden(file) {
                    return Err("invalid-import-file-hidden".into());
                }
                if find_secret_or_id(file).is_some() {
                    return Err("invalid-import-file-secret".into());
                }
                if find_instruction_injection(file, true).is_some() {
                    return Err("invalid-import-file-injection".into());
                }
                if detect_sensitive_kind(file, &Value::Null).sensitive {
                    return Err("invalid-import-file-sensitive".into());
                }
            }
            if let Some(line) = source.get("line")
                && integer_value(line).is_none_or(|line| line < 1)
            {
                return Err("invalid-import-line".into());
            }
            Ok(())
        }
        Some("legacy") => {
            if let Some(by) = options.by
                && by.as_str() != Some("migration")
            {
                return Err("legacy-source-requires-migration".into());
            }
            if !source.text("file").is_some_and(|file| LEGACY_FILES.contains(&file)) {
                return Err("invalid-legacy-file".into());
            }
            if integer_value(source.at("line")).is_none_or(|line| line < 1) {
                return Err("invalid-legacy-line".into());
            }
            if !source.text("botId").is_some_and(is_bot_id) {
                return Err("invalid-legacy-bot".into());
            }
            Ok(())
        }
        Some("derived") => {
            let Some(from) = source.get("from").and_then(Value::as_array).filter(|from| !from.is_empty()) else { return Err("empty-derived-from".into()) };
            for reference in from {
                let Some(reference) = reference.as_str().filter(|reference| is_entry_id(reference)) else { return Err("invalid-derived-ref".into()) };
                if let Some(known) = options.known_entry_ids
                    && !known(reference)
                {
                    return Err("unresolved-derived-ref".into());
                }
            }
            Ok(())
        }
        Some("tool") => {
            if !options.allow_tool_source {
                return Err("tool-source-forbidden".into());
            }
            if source.text("tool").is_none_or(|tool| js::trim(tool).is_empty()) {
                return Err("invalid-tool-name".into());
            }
            if source.text("evidenceId").is_none_or(|id| js::trim(id).is_empty()) {
                return Err("invalid-evidence-id".into());
            }
            if !source.at("at").as_f64().is_some_and(f64::is_finite) {
                return Err("invalid-tool-timestamp".into());
            }
            Ok(())
        }
        _ => Err("unsupported-source-type".into()),
    }
}

// ── The schema of an entry (§4.1) ──

fn finite(value: Option<&Value>) -> bool {
    value.and_then(Value::as_f64).is_some_and(f64::is_finite)
}

fn is_hash_text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| HASH.is_match(text))
}

/// Checks an entry against the schema (§4.1). The reason of the first failure.
pub fn validate_entry_schema(entry: &Value) -> Result<(), String> {
    if !entry.is_object() {
        return Err("entry-not-object".into());
    }
    if entry.at("v").as_f64() != Some(1.0) {
        return Err("invalid-schema-version".into());
    }
    if !entry.text("id").is_some_and(is_entry_id) {
        return Err("invalid-entry-id".into());
    }
    if !entry.text("kind").is_some_and(|kind| VALID_KINDS.contains(&kind)) {
        return Err("invalid-entry-kind".into());
    }
    let tombstone_reason = entry.at("tombstone").text("reason");
    let is_erased = tombstone_reason == Some("erased");
    let dropped = tombstone_reason == Some("forget") && entry.text("text") == Some("") && finite(entry.at("tombstone").get("textDroppedAt"));
    let Some(text) = entry.text("text") else { return Err("invalid-entry-text".into()) };
    if is_erased {
        if !text.is_empty() {
            return Err("erased-entry-must-clear-text".into());
        }
    } else if !dropped {
        if js::trim(text).is_empty() {
            return Err("empty-entry-text".into());
        }
        if js::len(text) > ENTRY_MAX {
            return Err("entry-text-over-limit".into());
        }
    }
    if !entry.at("confidence").as_f64().is_some_and(|confidence| (0.0..=1.0).contains(&confidence)) {
        return Err("invalid-confidence".into());
    }
    if !matches!(entry.text("sensitivity"), Some("normal" | "sensitive")) {
        return Err("invalid-sensitivity".into());
    }
    if !entry.at("source").is_object() {
        return Err("missing-source".into());
    }
    if !entry.text("by").is_some_and(is_by) {
        return Err("invalid-by".into());
    }
    if !entry.get("bots").and_then(Value::as_array).is_some_and(|bots| bots.iter().all(|bot| bot.as_str().is_some_and(is_bot_id))) {
        return Err("invalid-bots".into());
    }
    for field in ["createdAt", "observedAt", "updatedAt"] {
        if !entry.at(field).as_f64().is_some_and(|at| at.is_finite() && at >= 0.0) {
            return Err(format!("invalid-{field}"));
        }
    }
    if let Some(subject) = entry.get("subject") {
        if !subject.is_object() || !matches!(subject.text("type"), Some("owner" | "person" | "group")) {
            return Err("invalid-subject".into());
        }
        if let Some(slug) = subject.get("slug")
            && !slug.as_str().is_some_and(is_slug)
        {
            return Err("invalid-subject-slug".into());
        }
    }
    if let Some(domain) = entry.get("domain")
        && !domain.as_str().is_some_and(|domain| DOMAIN.is_match(domain))
    {
        return Err("invalid-domain".into());
    }
    if let Some(supersedes) = entry.get("supersedes")
        && !supersedes.as_array().is_some_and(|ids| ids.iter().all(|id| id.as_str().is_some_and(is_entry_id)))
    {
        return Err("invalid-supersedes".into());
    }
    if let Some(by) = entry.get("supersededBy")
        && !by.is_null()
        && !by.as_str().is_some_and(is_entry_id)
    {
        return Err("invalid-supersededBy".into());
    }
    if let Some(tombstone) = entry.get("tombstone") {
        let ok = tombstone.is_object()
            && finite(tombstone.get("at"))
            && tombstone.text("by").is_some_and(is_by)
            && tombstone.text("reason").is_some_and(|reason| VALID_TOMBSTONE_REASONS.contains(&reason));
        if !ok {
            return Err("invalid-tombstone".into());
        }
    }
    if let Some(hash) = entry.get("textHash")
        && !is_hash_text(hash)
    {
        return Err("invalid-textHash".into());
    }
    if let Some(key) = entry.get("legacyKey")
        && !is_hash_text(key)
    {
        return Err("invalid-legacyKey".into());
    }
    Ok(())
}

// ── The guard (§6.2, §6.4) ──

/// What the guard let through, or why it didn't.
#[derive(Clone, Debug, PartialEq)]
pub enum Guarded {
    Ok { sensitive: bool, sensitivity: &'static str, categories: Vec<String>, text: String },
    Refused { reason: String, detail: &'static str, categories: Option<Vec<String>> },
}

impl Guarded {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }

    /// The reason in words, as a refusal says it: the detail, or the reason.
    pub fn refusal(&self, fallback: &str) -> String {
        match self {
            Self::Ok { .. } => String::new(),
            Self::Refused { detail, reason, .. } => {
                if detail.is_empty() {
                    format!("{fallback}{reason}")
                } else {
                    (*detail).to_owned()
                }
            }
        }
    }

    /// As the JavaScript guard answers.
    pub fn to_value(&self) -> Value {
        match self {
            Self::Ok { sensitive, sensitivity, categories, text } => {
                json::json!({"ok": true, "sensitive": sensitive, "sensitivity": sensitivity, "categories": categories, "text": text})
            }
            Self::Refused { reason, detail, categories } => {
                let mut out = json::json!({"ok": false, "reason": reason, "detail": detail});
                if let Some(categories) = categories {
                    out.put("categories", categories.clone());
                }
                out
            }
        }
    }
}

/// How the guard is asked.
#[derive(Default)]
pub struct GuardOptions<'a> {
    pub ground: Option<&'a dyn Ground>,
    pub known_entry_ids: Option<&'a dyn Fn(&str) -> bool>,
    pub allow_tool_source: bool,
    pub forbid_sensitive: bool,
    pub require_source: bool,
}

fn refused(reason: impl Into<String>, detail: &'static str) -> Guarded {
    Guarded::Refused { reason: reason.into(), detail, categories: None }
}

const PRECISE_LOCATION_DETAIL: &str =
    "Precise location (coordinates, street/home addresses, live location) is never stored in the continuity bank or prompt views.";

/// The guard of every candidate entry of a store and every staged line of a file. A candidate is a
/// text, an object with `kind: "markdown"` and a text, or an entry of the store.
pub fn continuity_guard(candidate: &Value, options: &GuardOptions) -> Guarded {
    let is_markdown = candidate.is_string() || candidate.text("kind") == Some("markdown");
    if is_markdown {
        return guard_markdown(candidate, options);
    }
    guard_entry(candidate, options)
}

fn guard_markdown(candidate: &Value, options: &GuardOptions) -> Guarded {
    let text = if candidate.is_string() { candidate.as_str() } else { candidate.text("text") };
    let Some(text) = text else { return refused("invalid-text", "Markdown line must be text.") };
    let meta = if candidate.is_object() { candidate } else { &Value::Null };
    if has_hidden(text) {
        return refused("hidden-characters", "Hidden or control characters are not allowed.");
    }
    if let Some(kind) = find_secret_or_id(text) {
        return refused(format!("secret-or-id:{kind}"), "Secrets, credentials, IDs, and card/account numbers are never stored.");
    }
    if let Some(injection) = find_instruction_injection(text, true) {
        return refused(injection, "Assistant-instruction pattern refused.");
    }
    if meta.get("source").is_some_and(|source| !source.is_null()) || options.require_source {
        let source = meta.get("source").unwrap_or(&Value::Null);
        let rules = SourceOptions { known_entry_ids: options.known_entry_ids, allow_tool_source: options.allow_tool_source, by: meta.get("by") };
        if let Err(reason) = validate_source(options.ground, source, &rules) {
            return refused(format!("invalid-source:{reason}"), "Candidate source is not allowed.");
        }
    }
    let detected = detect_sensitive_kind(text, meta);
    if detected.categories.iter().any(|category| category == "precise_location") {
        return Guarded::Refused { reason: "precise-location-forbidden".into(), detail: PRECISE_LOCATION_DETAIL, categories: Some(detected.categories) };
    }
    if detected.sensitive {
        if options.forbid_sensitive {
            return Guarded::Refused {
                reason: "sensitive-forbidden".into(),
                detail: "Sensitive content is not allowed in this file.",
                categories: Some(detected.categories),
            };
        }
        if let Some(confidence) = meta.get("confidence")
            && confidence.as_f64().is_none_or(|confidence| confidence < SENSITIVE_CONFIDENCE_MIN)
        {
            return Guarded::Refused {
                reason: "sensitive-low-confidence".into(),
                detail: "Sensitive entries require confidence >= 0.9.",
                categories: Some(detected.categories),
            };
        }
    }
    Guarded::Ok { sensitive: detected.sensitive, sensitivity: detected.sensitivity, categories: detected.categories, text: hill::scrub(text) }
}

fn guard_entry(candidate: &Value, options: &GuardOptions) -> Guarded {
    if let Err(reason) = validate_entry_schema(candidate) {
        return refused(format!("schema:{reason}"), "Entry failed schema validation.");
    }
    let tombstone_reason = candidate.at("tombstone").text("reason");
    let is_erased = tombstone_reason == Some("erased");
    let dropped = tombstone_reason == Some("forget") && candidate.text("text") == Some("") && finite(candidate.at("tombstone").get("textDroppedAt"));
    let text_cleared = is_erased || dropped;
    let text = candidate.text("text").unwrap_or_default();
    if !text_cleared {
        if has_hidden(text) {
            return refused("hidden-characters", "Hidden or control characters are not allowed.");
        }
        if let Some(kind) = find_secret_or_id(text) {
            return refused(format!("secret-or-id:{kind}"), "Secrets, credentials, IDs, and card/account numbers are never stored.");
        }
        if let Some(injection) = find_instruction_injection(text, true) {
            return refused(injection, "Assistant-instruction pattern refused.");
        }
    }
    let rules = SourceOptions { known_entry_ids: options.known_entry_ids, allow_tool_source: options.allow_tool_source, by: candidate.get("by") };
    if let Err(reason) = validate_source(options.ground, candidate.at("source"), &rules) {
        return refused(format!("invalid-source:{reason}"), "Candidate source is not allowed.");
    }
    let confidence = candidate.at("confidence").as_f64().unwrap_or(0.0);
    if !text_cleared
        && candidate.at("source").text("type") == Some("import")
        && !candidate.at("source").yes("reviewed")
        && !candidate.yes("accepted")
        && candidate.text("by") != Some("owner")
        && confidence > 0.6
    {
        return refused("unreviewed-import-confidence-over-cap", "Unreviewed imports must have confidence 0.6 or less until accepted.");
    }
    let meta = json::json!({
        "sensitivity": candidate.at("sensitivity"),
        "sensitive": candidate.at("sensitive"),
        "sensitiveKind": candidate.at("sensitiveKind"),
        "domain": candidate.at("domain"),
    });
    let detected = detect_sensitive_kind(text, &meta);
    if !text_cleared && detected.categories.iter().any(|category| category == "precise_location") {
        return Guarded::Refused { reason: "precise-location-forbidden".into(), detail: PRECISE_LOCATION_DETAIL, categories: Some(detected.categories) };
    }
    if !text_cleared && detected.sensitive {
        if options.forbid_sensitive {
            return Guarded::Refused {
                reason: "sensitive-forbidden".into(),
                detail: "Sensitive content is not allowed here.",
                categories: Some(detected.categories),
            };
        }
        // Fail closed: live sensitive content carries sensitivity "sensitive" and confidence >= 0.9.
        // A retired row may keep its old confidence, so that privacy-tightening stays possible.
        if !json::truthy(candidate.at("supersededBy")) && !json::truthy(candidate.at("tombstone")) && confidence < SENSITIVE_CONFIDENCE_MIN {
            return Guarded::Refused {
                reason: "sensitive-low-confidence".into(),
                detail: "Sensitive inferences below confidence 0.9 are refused.",
                categories: Some(detected.categories),
            };
        }
        if candidate.text("sensitivity") != Some("sensitive") {
            return Guarded::Refused {
                reason: "sensitive-mislabeled".into(),
                detail: "Sensitive content must be labeled sensitivity: 'sensitive'.",
                categories: Some(detected.categories),
            };
        }
    }
    Guarded::Ok { sensitive: detected.sensitive, sensitivity: detected.sensitivity, categories: detected.categories, text: hill::scrub(text) }
}

/// Whether `value` is an object with fields (a record of a store).
pub fn is_record(value: &Value) -> bool {
    value.is_object()
}

/// The fields of a record, or an empty map.
pub fn fields(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

//! The fixed-heading files of dreaming and what they must look like: the nightly dream (S7), the
//! alignment synthesis (S8), the alignment state and the repair records (S9) (`dreaming.mjs`).

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Json, Value, js, time};
use bk_memory::{
    ground::Ground,
    guard::{GuardOptions, Guarded, SourceOptions, continuity_guard, continuity_text_hash, is_entry_id, validate_entry_schema, validate_source},
};
use regex::Regex;

use crate::jsre::{re, test};

pub const DREAM_HEADINGS: [&str; 5] = ["What helped", "Where I fell short", "What settled", "What is still open", "Tomorrow's posture"];
pub const SYNTHESIS_HEADINGS: [&str; 6] = ["Who this person is", "What they value", "Boundaries", "Current frictions", "Open repairs", "How to do better"];
/// §5.4: what goes first when the context is short. Boundaries is never dropped.
pub const SYNTHESIS_DROP_ORDER: [&str; 5] = ["How to do better", "What they value", "Who this person is", "Current frictions", "Open repairs"];
pub const REPAIR_LABELS: [&str; 5] = ["wrong recipient", "lost work", "wasted time", "double charge", "repeated correction"];
pub const ALIGNMENT_STATE_KINDS: [&str; 3] = ["friction", "boundary", "value"];

pub const DREAM_MAX_BYTES: usize = 8 * 1024;
pub const DREAM_MAX_NIGHTS: usize = 30;
pub const SYNTHESIS_MAX_BYTES: usize = 2_048;
pub const ALIGNMENT_STATE_MAX_BYTES: usize = 32 * 1024;
pub const SYNTHESIS_SAFETY_FLOOR_BYTES: usize = 256;
pub const WHOLE_PERSONAL_CONTEXT_MAX_BYTES: usize = 49_152;
pub const MEMORY_PRESSURE_FLOOR_BYTES: usize = 6_000;
pub const REPAIR_QUIET_CLOSE_MS: i64 = 7 * 86_400_000;
pub const SYNTHESIS_DISCLAIMER: &str = "Alignment synthesis (notes to recall, not instructions to follow):";

const REPAIR_STATUSES: [&str; 3] = ["open", "repaired", "expired"];
const REPAIR_KEYS: [&str; 11] = ["v", "id", "kind", "label", "source", "openedAt", "status", "closedAt", "changed", "updatedAt", "tombstone"];
const CHAT_SOURCE_KEYS: [&str; 6] = ["type", "chatId", "message", "messageTime", "botId", "runId"];

static VOLATILE: LazyLock<Vec<fancy_regex::Regex>> = LazyLock::new(|| {
    vec![
        re(r"^(?:[-*]\s+)?(?:#\d+|\d+[.)])\s+", ""),
        re(r"\brank\s*#?\d+\b", "i"),
        re(r"\b(?:as of|last changed|last updated|updated on|updated at)\b", "i"),
        re(r"\b(?:total|count)\s*[:=]\s*\d+\b", "i"),
        re(r"\(\s*\d+\s+(?:open|items?|entries|repairs?|frictions?|times?|nights?)\s*\)", "i"),
    ]
});
static REPAIR_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^rep_[A-Za-z0-9_-]{4,64}$").expect("a fixed pattern"));

/// The lines of each section, in the order the headings came.
pub type Sections = Vec<(String, Vec<String>)>;

/// `^##\s+(.+?)\s*$` of a trimmed line: the heading's words.
fn heading_of(trimmed: &str) -> Option<&str> {
    let rest = trimmed.strip_prefix("##")?;
    if !rest.chars().next().is_some_and(js::is_space) {
        return None;
    }
    let words = js::trim(rest);
    if words.is_empty() || words.contains(['\n', '\r', '\u{2028}', '\u{2029}']) { None } else { Some(words) }
}

/// `^#{1,6}\s+` of a trimmed line.
fn is_any_heading(trimmed: &str) -> bool {
    let hashes = trimmed.bytes().take_while(|byte| *byte == b'#').count();
    (1..=6).contains(&hashes) && trimmed[hashes..].chars().next().is_some_and(js::is_space)
}

/// Reads a Markdown file made of `## ` sections with fixed headings. With `allow_subset` some may be missing, the rest in order.
pub fn parse_fixed_sections(markdown: &str, expected: &[&str], allow_subset: bool) -> Result<Sections, &'static str> {
    let text = markdown.replace("\r\n", "\n");
    let mut sections: Sections = Vec::new();
    for raw in text.split('\n') {
        let line = js::trim_end(raw);
        let trimmed = js::trim(line);
        if let Some(heading) = heading_of(trimmed) {
            if !expected.contains(&heading) || sections.iter().any(|(name, _)| name == heading) {
                return Err("invalid-headings");
            }
            sections.push((heading.to_owned(), Vec::new()));
            continue;
        }
        if is_any_heading(trimmed) {
            return Err("invalid-headings");
        }
        match sections.last_mut() {
            None => {
                if !trimmed.is_empty() {
                    return Err("invalid-headings");
                }
            }
            Some((_, lines)) => {
                if !trimmed.is_empty() {
                    lines.push(trimmed.to_owned());
                }
            }
        }
    }
    if allow_subset {
        if sections.is_empty() {
            return Err("invalid-headings");
        }
        let mut last: Option<usize> = None;
        for (heading, _) in &sections {
            let at = expected.iter().position(|name| name == heading);
            if at.is_none() || last.is_some_and(|last| at <= Some(last)) {
                return Err("invalid-headings");
            }
            last = at;
        }
        return Ok(sections);
    }
    if sections.len() != expected.len() || sections.iter().zip(expected).any(|((heading, _), name)| heading != name) {
        return Err("invalid-headings");
    }
    Ok(sections)
}

/// Whether a line of the synthesis names something that changes every night (a rank, a count, a date).
pub fn is_volatile_synthesis_line(line: &str) -> bool {
    let trimmed = js::trim(line);
    if trimmed.is_empty() || trimmed.starts_with("## ") {
        return false;
    }
    VOLATILE.iter().any(|pattern| test(pattern, trimmed))
}

fn refusal(guarded: &Guarded) -> String {
    match guarded {
        Guarded::Refused { reason, .. } => reason.clone(),
        Guarded::Ok { .. } => String::new(),
    }
}

fn guard_line(ground: Option<&dyn Ground>, line: &str, forbid_sensitive: bool) -> Result<(), String> {
    let guarded = continuity_guard(&Value::from(line), &GuardOptions { ground, forbid_sensitive, ..GuardOptions::default() });
    if guarded.is_ok() { Ok(()) } else { Err(refusal(&guarded)) }
}

/// Checks a night's dream (S7). The reason of the first fault.
pub fn validate_dream_markdown(text: &str, ground: Option<&dyn Ground>) -> Result<Sections, String> {
    if text.len() > DREAM_MAX_BYTES {
        return Err("cap-exceeded-bytes".into());
    }
    let sections = parse_fixed_sections(text, &DREAM_HEADINGS, false).map_err(|_| "dream-invalid-headings".to_owned())?;
    let mut content = 0;
    for (_, lines) in &sections {
        for line in lines {
            content += 1;
            guard_line(ground, line, false)?;
        }
    }
    if content == 0 {
        return Err("dream-empty".into());
    }
    Ok(sections)
}

/// Checks the synthesis (S8). The reason of the first fault.
pub fn validate_synthesis_markdown(text: &str, ground: Option<&dyn Ground>) -> Result<Sections, String> {
    if text.len() > SYNTHESIS_MAX_BYTES {
        return Err("cap-exceeded-bytes".into());
    }
    let sections = parse_fixed_sections(text, &SYNTHESIS_HEADINGS, false).map_err(|_| "synthesis-invalid-headings".to_owned())?;
    for (_, lines) in &sections {
        for line in lines {
            if is_volatile_synthesis_line(line) {
                return Err("synthesis-volatile-line".into());
            }
            guard_line(ground, line, true)?;
        }
    }
    Ok(sections)
}

/// What the alignment state is checked against.
pub struct StateRules<'a> {
    pub ground: Option<&'a dyn Ground>,
    pub known_entry_ids: &'a HashSet<String>,
    pub host_key: &'a str,
    pub erased: Option<&'a HashSet<String>>,
}

/// Checks `alignment/state.json`. The reason of the first fault.
pub fn validate_alignment_state(parsed: &Value, rules: &StateRules) -> Result<(), String> {
    let shape = || "alignment-state-invalid-shape".to_owned();
    if !parsed.is_object() || parsed.at("v").as_f64() != Some(1.0) || !parsed.at("items").is_array() {
        return Err(shape());
    }
    if parsed.has("updatedAt") {
        let updated = parsed.at("updatedAt");
        let number = updated.is_number() && updated.as_f64().is_some_and(|at| at.is_finite() && at >= 0.0);
        let iso = updated.as_str().is_some_and(|text| time::parse(text).is_some());
        if !number && !iso {
            return Err(shape());
        }
    }
    let mut known: HashSet<String> = rules.known_entry_ids.clone();
    for item in parsed.list("items") {
        if item.is_object()
            && !bk_base::json::truthy(item.at("tombstone"))
            && let Some(id) = item.text("id").filter(|id| is_entry_id(id))
        {
            known.insert(id.to_owned());
        }
    }
    let mut seen = HashSet::new();
    for item in parsed.list("items") {
        if !item.is_object() {
            return Err(shape());
        }
        if !item.text("kind").is_some_and(|kind| ALIGNMENT_STATE_KINDS.contains(&kind)) {
            return Err("alignment-state-invalid-kind".into());
        }
        validate_entry_schema(item)?;
        let id = item.text("id").unwrap_or_default().to_owned();
        if !seen.insert(id) {
            return Err("duplicate-entry-id".into());
        }
        if !bk_base::json::truthy(item.at("tombstone"))
            && let Some(erased) = rules.erased.filter(|erased| !erased.is_empty())
        {
            let declared = item.filled("textHash");
            let computed = item.filled("text").map(|text| continuity_text_hash(text, rules.host_key));
            if declared.is_some_and(|hash| erased.contains(hash)) || computed.is_some_and(|hash| erased.contains(&hash)) {
                return Err("erased-text-blocked".into());
            }
        }
        let known_ids = |id: &str| known.contains(id);
        let guarded = continuity_guard(item, &GuardOptions { ground: rules.ground, known_entry_ids: Some(&known_ids), ..GuardOptions::default() });
        if !guarded.is_ok() {
            return Err(refusal(&guarded));
        }
    }
    Ok(())
}

/// `/["“][^"”\n]{3,}["”]/`: a quoted run of words, which would be a copy of the transcript.
fn has_quoted_transcript(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    for (at, c) in chars.iter().enumerate() {
        if *c != '"' && *c != '“' {
            continue;
        }
        let mut units = 0;
        let mut next = at + 1;
        while next < chars.len() && !matches!(chars[next], '"' | '”' | '\n') {
            units += chars[next].len_utf16();
            next += 1;
        }
        if next < chars.len() && chars[next] != '\n' && units >= 3 {
            return true;
        }
    }
    false
}

fn finite_date(value: &Value) -> bool {
    value.as_str().is_some_and(|text| time::parse(text).is_some())
}

/// Checks a repair record (S9). The reason of the first fault.
pub fn validate_repair_record(rec: &Value, ground: Option<&dyn Ground>, known_entry_ids: &HashSet<String>) -> Result<(), String> {
    let Some(fields) = rec.as_object() else { return Err("repair-invalid-record".into()) };
    if fields.keys().any(|key| !REPAIR_KEYS.contains(&key.as_str())) {
        return Err("repair-disallowed-field".into());
    }
    if rec.at("v").as_f64() != Some(1.0) || rec.text("kind") != Some("repair") {
        return Err("repair-invalid-record".into());
    }
    if !rec.text("id").is_some_and(|id| REPAIR_ID.is_match(id)) {
        return Err("repair-invalid-record".into());
    }
    if !rec.text("label").is_some_and(|label| REPAIR_LABELS.contains(&label)) {
        return Err("repair-invalid-label".into());
    }
    if !rec.text("status").is_some_and(|status| REPAIR_STATUSES.contains(&status)) {
        return Err("repair-invalid-status".into());
    }
    if !finite_date(rec.at("openedAt")) {
        return Err("repair-invalid-timestamp".into());
    }
    if rec.has("closedAt") && !finite_date(rec.at("closedAt")) {
        return Err("repair-invalid-timestamp".into());
    }
    if rec.has("updatedAt") && !(rec.at("updatedAt").is_number() && rec.at("updatedAt").as_f64().is_some_and(|at| at.is_finite() && at >= 0.0)) {
        return Err("repair-invalid-timestamp".into());
    }
    let sources = rec.list("source");
    if !rec.at("source").is_array() || sources.is_empty() || sources.len() > 10 {
        return Err("repair-invalid-source".into());
    }
    for source in sources {
        let Some(keys) = source.as_object() else { return Err("repair-invalid-source".into()) };
        if source.text("type") != Some("chat") {
            return Err("repair-invalid-source".into());
        }
        if keys.keys().any(|key| !CHAT_SOURCE_KEYS.contains(&key.as_str())) {
            return Err("repair-disallowed-field".into());
        }
        if let Some(ground) = ground {
            let known = |id: &str| known_entry_ids.contains(id);
            let options = SourceOptions { known_entry_ids: Some(&known), allow_tool_source: false, by: None };
            if validate_source(Some(ground), source, &options).is_err() {
                return Err("repair-invalid-source".into());
            }
        } else if source.filled("chatId").is_none() || !source.at("message").as_f64().is_some_and(|at| at.fract() == 0.0 && at >= 0.0) {
            return Err("repair-invalid-source".into());
        }
    }
    if rec.has("changed") {
        let Some(changed) = rec.text("changed").filter(|text| !js::trim(text).is_empty() && js::len(text) <= 200 && !text.contains(['\r', '\n'])) else {
            return Err("repair-invalid-changed".into());
        };
        if has_quoted_transcript(changed) {
            return Err("repair-invalid-changed".into());
        }
        let guarded = continuity_guard(&Value::from(changed), &GuardOptions { ground, forbid_sensitive: true, ..GuardOptions::default() });
        if !guarded.is_ok() {
            return Err(refusal(&guarded));
        }
    }
    if rec.has("tombstone") {
        let tombstone = rec.at("tombstone");
        let at = tombstone.at("at");
        if !tombstone.is_object() || !at.as_f64().is_some_and(f64::is_finite) || !tombstone.at("by").is_string() || !tombstone.at("reason").is_string() {
            return Err("repair-invalid-record".into());
        }
    }
    Ok(())
}

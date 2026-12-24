//! Learned skills that are measured: the schema of a skill's `measure`, how evidence for it is
//! gathered, near-duplicate skills merged, a skill judged by the friction it was meant to remove,
//! and the daily review that keeps, extends or retires each.
//!
//! Follows `learned-skills.mjs` (Continuity 12, §4, §7.4, §9).

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{
    Error, Json, Map, Result, Value, js,
    json::{self, json, truthy},
    time,
};
use bk_memory::{
    files::Failure,
    ground::Ground,
    guard::{
        GuardOptions, IMPORT_PROVIDERS, LEGACY_FILES, SourceOptions, continuity_guard, is_bot_id, is_entry_id, is_owner_only_chat, resolve_chat_source,
        scrub_text, validate_source,
    },
};
use fancy_regex::Regex;

use crate::{
    jsre::{re, try_re},
    scoring::{DAY, Window, judge, window_stats},
};

pub const MAX_ACTIVE_LEARNED_SKILLS: usize = 20;
pub const DEFAULT_REVIEW_WINDOW_DAYS: i64 = 21;
pub const KEPT_RECHECK_WINDOW_DAYS: i64 = 90;
pub const MIN_REVIEW_TURNS: f64 = 30.0;
pub const MAX_EVIDENCE_ITEMS: usize = 12;

const SKILL_MEASURE_KEYS: [&str; 7] = ["evidence", "proxy", "successCriterion", "windowDays", "reviewAfter", "status", "rationale"];
const SOURCE_TYPES: [&str; 5] = ["chat", "tool", "import", "legacy", "derived"];
const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

const STOP_WORDS: [&str; 51] = [
    "a", "an", "and", "are", "as", "at", "be", "before", "by", "can", "check", "do", "does", "for", "from", "get", "has", "have", "if", "in", "into", "is",
    "it", "its", "make", "need", "of", "on", "or", "out", "run", "set", "should", "step", "steps", "that", "the", "their", "them", "then", "there", "these",
    "they", "this", "to", "up", "use", "using", "when", "with", "you",
];

fn has_forbidden_keys(value: &Value) -> bool {
    value.as_object().is_some_and(|map| map.keys().any(|key| FORBIDDEN_KEYS.contains(&key.as_str())))
}

fn is_valid_iso_timestamp(value: &Value) -> bool {
    let Some(text) = value.as_str() else { return false };
    let trimmed = js::trim(text);
    !trimmed.is_empty() && js::len(trimmed) <= 64 && time::parse(trimmed).is_some()
}

/// True when a learned skill has been retired (moved aside, kept on the bot record, left out of disk and sessions).
pub fn is_retired(skill: &Value) -> bool {
    skill.at("measure").text("status") == Some("retired")
}

/// `isRetiredLearnedSkill`.
pub fn is_retired_skill(skill: &Value) -> bool {
    is_retired(skill)
}

/// True when a learned skill is active: trial, kept, or older than the measure.
pub fn is_active(skill: &Value) -> bool {
    truthy(skill) && !is_retired(skill)
}

/// The active ones of a list of learned skills.
pub fn active_learned_skills(list: &[Value]) -> Vec<Value> {
    list.iter().filter(|skill| is_active(skill)).cloned().collect()
}

/// Concurrency token for operations keyed by skill name (§7.4): `updatedAt`, else `at`.
pub fn skill_concurrency_token(skill: &Value) -> String {
    match (skill.filled("updatedAt"), skill.filled("at")) {
        (Some(updated), _) => updated.to_owned(),
        (None, Some(at)) => at.to_owned(),
        _ => String::new(),
    }
}

/// A fresh ISO `updatedAt` token that differs from the previous concurrency token.
pub fn next_skill_updated_at(previous: &Value, now: i64) -> String {
    let token = skill_concurrency_token(previous);
    let iso = time::iso(now);
    if iso != token { iso } else { time::iso(now + 1) }
}

fn disallowed(source: &Value, allowed: &[&str]) -> bool {
    source.as_object().is_some_and(|map| map.keys().any(|key| !allowed.contains(&key.as_str())))
}

fn positive_number(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.is_finite() && number > 0.0)
}

fn non_blank(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !js::trim(text).is_empty())
}

/// The structure of a §4.2 source: the same rules as the continuity guard, without the workspace.
/// Used for inverse operations, offline checks, and deleted-chat historical preservation.
pub fn validate_source_structure(source: &Value, bot_id: Option<&str>) -> std::result::Result<(), &'static str> {
    if !source.is_object() || has_forbidden_keys(source) {
        return Err("invalid-source:missing-source");
    }
    let Some(kind) = source.text("type").filter(|kind| SOURCE_TYPES.contains(kind)) else { return Err("invalid-source:unsupported-source-type") };
    let integer = |value: &Value| json::whole(value);
    match kind {
        "chat" => {
            if disallowed(source, &["type", "chatId", "message", "messageTime", "botId", "runId"]) {
                return Err("workspace-op-disallowed-field");
            }
            match source.text("chatId") {
                Some(id) if !js::trim(id).is_empty() && js::len(id) <= 120 => {}
                _ => return Err("invalid-source:missing-chat-id"),
            }
            if integer(source.at("message")).is_none_or(|index| index < 0) {
                return Err("invalid-source:invalid-message-index");
            }
            if !positive_number(source.at("messageTime")) {
                return Err("invalid-source:invalid-message-time");
            }
            if !source.text("botId").is_some_and(is_bot_id) {
                return Err("invalid-source:invalid-bot-id");
            }
            if bot_id.is_some_and(|bot| !bot.is_empty() && source.text("botId") != Some(bot)) {
                return Err("invalid-source:invalid-bot-id");
            }
            if source.has("runId") && !source.text("runId").is_some_and(|run| !js::trim(run).is_empty() && js::len(run) <= 120) {
                return Err("invalid-source:invalid-chat-source");
            }
            Ok(())
        }
        "tool" => {
            if disallowed(source, &["type", "tool", "evidenceId", "at"]) {
                return Err("workspace-op-disallowed-field");
            }
            if !non_blank(source.at("tool")) {
                return Err("invalid-source:invalid-tool-name");
            }
            if !non_blank(source.at("evidenceId")) {
                return Err("invalid-source:invalid-evidence-id");
            }
            if !positive_number(source.at("at")) {
                return Err("invalid-source:invalid-tool-timestamp");
            }
            Ok(())
        }
        "import" => {
            if disallowed(source, &["type", "importId", "provider", "file", "line"]) {
                return Err("workspace-op-disallowed-field");
            }
            if !non_blank(source.at("importId")) {
                return Err("invalid-source:invalid-import-id");
            }
            if !source.text("provider").is_some_and(|provider| IMPORT_PROVIDERS.contains(&provider)) {
                return Err("invalid-source:invalid-import-provider");
            }
            if source.has("file") && !non_blank(source.at("file")) {
                return Err("invalid-source:invalid-import-file");
            }
            if source.has("line") && integer(source.at("line")).is_none_or(|line| line < 1) {
                return Err("invalid-source:invalid-import-line");
            }
            Ok(())
        }
        "legacy" => {
            if disallowed(source, &["type", "file", "line", "botId"]) {
                return Err("workspace-op-disallowed-field");
            }
            if !source.text("file").is_some_and(|file| LEGACY_FILES.contains(&file)) {
                return Err("invalid-source:invalid-legacy-file");
            }
            if integer(source.at("line")).is_none_or(|line| line < 1) {
                return Err("invalid-source:invalid-legacy-line");
            }
            if !source.text("botId").is_some_and(is_bot_id) || bot_id.is_some_and(|bot| !bot.is_empty() && source.text("botId") != Some(bot)) {
                return Err("invalid-source:invalid-legacy-bot");
            }
            Ok(())
        }
        _ => {
            if disallowed(source, &["type", "from"]) {
                return Err("workspace-op-disallowed-field");
            }
            let from = source.list("from");
            if from.is_empty() {
                return Err("invalid-source:empty-derived-from");
            }
            if !from.iter().all(|reference| reference.as_str().is_some_and(is_entry_id)) {
                return Err("invalid-source:invalid-derived-ref");
            }
            Ok(())
        }
    }
}

fn evidence_key(evidence: &Value) -> String {
    if !evidence.is_object() {
        return String::new();
    }
    let show = |key: &str| js::string(evidence.at(key));
    let shown = |key: &str| if evidence.at(key).is_null() { String::new() } else { show(key) };
    match evidence.text("type") {
        Some("chat") => format!("chat:{}:{}:{}:{}", show("chatId"), show("message"), show("messageTime"), show("botId")),
        Some("tool") => format!("tool:{}:{}:{}", show("tool"), show("evidenceId"), show("at")),
        Some("import") => format!("import:{}:{}:{}:{}", show("provider"), show("importId"), shown("file"), shown("line")),
        Some("legacy") => format!("legacy:{}:{}:{}", shown("botId"), show("file"), show("line")),
        Some("derived") => format!(
            "derived:{}",
            evidence.list("from").iter().map(|item| if item.is_null() { String::new() } else { js::string(item) }).collect::<Vec<_>>().join(",")
        ),
        _ => js::stringify(evidence),
    }
}

/// Deduplicates §4.2 sources, keeping the order they came in, up to `limit`.
pub fn dedupe_evidence(list: &[Value], limit: usize) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        if !item.is_object() {
            continue;
        }
        let key = evidence_key(item);
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        out.push(item.clone());
        if out.len() >= limit {
            break;
        }
    }
    out
}

fn guard_reason(ground: Option<&dyn Ground>, text: &str) -> Option<String> {
    let guarded = continuity_guard(&Value::from(text), &GuardOptions { ground, forbid_sensitive: true, ..GuardOptions::default() });
    match guarded {
        bk_memory::guard::Guarded::Ok { .. } => None,
        bk_memory::guard::Guarded::Refused { reason, .. } => Some(reason),
    }
}

/// How a measure is checked.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Check {
    #[default]
    Patch,
    /// An Undo: evidence whose chat was deleted since stays, a chat other people read still refuses.
    Inverse,
}

/// Validates a §9 `bot.learnedSkills[i].measure`, or says why not with the code upkeep knows.
pub fn validate_skill_measure(
    measure: &Value,
    ground: Option<&dyn Ground>,
    bot_id: Option<&str>,
    existing: Option<&Value>,
    check: Check,
) -> std::result::Result<Value, String> {
    let invalid = || "workspace-op-invalid-value".to_owned();
    if !measure.is_object() || has_forbidden_keys(measure) {
        return Err(invalid());
    }
    if disallowed(measure, &SKILL_MEASURE_KEYS) {
        return Err("workspace-op-disallowed-field".into());
    }
    if SKILL_MEASURE_KEYS.iter().any(|key| !measure.has(key)) {
        return Err(invalid());
    }
    if !measure.text("status").is_some_and(|status| matches!(status, "trial" | "kept" | "retired")) {
        return Err("workspace-op-invalid-status".into());
    }
    if !json::whole(measure.at("windowDays")).is_some_and(|days| (1..=365).contains(&days)) {
        return Err(invalid());
    }
    if !is_valid_iso_timestamp(measure.at("reviewAfter")) {
        return Err(invalid());
    }
    for (field, max) in [("proxy", 240), ("successCriterion", 300), ("rationale", 600)] {
        let Some(text) = measure.text(field).filter(|text| !js::trim(text).is_empty() && js::len(text) <= max) else { return Err(invalid()) };
        if let Some(reason) = guard_reason(ground, text) {
            return Err(reason);
        }
    }
    let evidence = measure.list("evidence");
    if !measure.at("evidence").is_array() || evidence.len() > MAX_EVIDENCE_ITEMS {
        return Err(invalid());
    }
    let earlier = existing.map(|measure| measure.list("evidence")).unwrap_or_default();
    for item in evidence {
        validate_source_structure(item, bot_id).map_err(str::to_owned)?;
        let Some(ground) = ground else { continue };
        if check == Check::Inverse {
            if item.text("type") == Some("chat")
                && let Some(chat) = item.text("chatId").and_then(|id| ground.chat(id))
                && !is_owner_only_chat(ground, chat)
            {
                return Err("invalid-source:not-owner-only-chat".into());
            }
            continue;
        }
        if let Err(reason) = validate_source(Some(ground), item, &SourceOptions::default()) {
            let kept = matches!(reason.as_str(), "chat-not-found" | "source-no-longer-in-chat") && earlier.iter().any(|previous| previous == item);
            if !kept {
                let coded = if reason.starts_with("invalid-source:") || reason.starts_with("source-bot-written:") {
                    reason
                } else {
                    format!("invalid-source:{reason}")
                };
                return Err(coded);
            }
        }
    }
    Ok(measure.clone())
}

/// Resolves the signals that triggered a skill into verified owner-only §4.2 chat sources.
pub fn collect_signal_evidence(ground: Option<&dyn Ground>, bot_id: Option<&str>, signals: &[Value], limit: usize) -> Vec<Value> {
    let (Some(ground), Some(bot_id)) = (ground, bot_id.filter(|bot| !bot.is_empty())) else { return Vec::new() };
    if signals.is_empty() {
        return Vec::new();
    }
    let time_of = |signal: &Value| {
        let number = js::to_number(signal.at("t"));
        if number.is_nan() { 0.0 } else { number }
    };
    let mut sorted: Vec<&Value> = signals.iter().collect();
    sorted.sort_by(|a, b| time_of(b).partial_cmp(&time_of(a)).unwrap_or(std::cmp::Ordering::Equal));
    let mut out = Vec::new();
    for signal in sorted {
        let Some(chat) = signal.filled("chat").and_then(|id| ground.chat(id)) else { continue };
        if !is_owner_only_chat(ground, chat) {
            continue;
        }
        let messages = &chat.messages;
        let mut index = signal.filled("run").and_then(|run| messages.iter().rposition(|m| m.role == "user" && m.run_id.as_deref() == Some(run)));
        if index.is_none()
            && let Some(at) = signal.at("t").as_f64().filter(|at| at.is_finite())
        {
            let mut best = f64::INFINITY;
            for (at_index, message) in messages.iter().enumerate().rev() {
                let Some(sent) = message.time.filter(|_| message.role == "user") else { continue };
                let distance = (sent as f64 - at).abs();
                if distance <= 120_000.0 && distance <= best {
                    best = distance;
                    index = Some(at_index);
                }
            }
        }
        let Some(index) = index else { continue };
        let message = messages.get(index);
        let message_time = message
            .and_then(|m| m.time)
            .filter(|time| *time > 0)
            .map(|time| time as f64)
            .or_else(|| Some(js::to_number(signal.at("t"))).filter(|time| time.is_finite() && *time > 0.0));
        let Some(message_time) = message_time else { continue };
        let run_id = message.and_then(|m| m.run_id.clone()).filter(|id| !id.is_empty()).or_else(|| signal.filled("run").map(str::to_owned));
        let mut candidate = Map::new();
        candidate.insert("type".into(), "chat".into());
        candidate.insert("chatId".into(), chat.id.clone().into());
        candidate.insert("message".into(), json!(index));
        candidate.insert("messageTime".into(), json::number(message_time));
        candidate.insert("botId".into(), bot_id.into());
        if let Some(run) = &run_id {
            candidate.insert("runId".into(), run.clone().into());
        }
        let candidate = Value::Object(candidate);
        let Ok(resolved) = resolve_chat_source(ground, &candidate) else { continue };
        let mut entry = Map::new();
        entry.insert("type".into(), "chat".into());
        entry.insert("chatId".into(), chat.id.clone().into());
        entry.insert("message".into(), json!(resolved.index));
        entry.insert("messageTime".into(), resolved.message.time.map_or_else(|| json::number(message_time), Value::from));
        entry.insert("botId".into(), bot_id.into());
        if let Some(run) = run_id {
            entry.insert("runId".into(), run.into());
        }
        out.push(Value::Object(entry));
        if out.len() >= limit * 2 {
            break;
        }
    }
    dedupe_evidence(&out, limit)
}

/// What a text field of a measure holds after it was cleaned and guarded.
fn guarded_text(ground: Option<&dyn Ground>, raw: &Value, fallback: &str, max: usize, strict_label: Option<&str>) -> Result<String> {
    let text = if raw.is_null() { String::new() } else { js::string(raw) };
    let cleaned = js::trim(js::head(&scrub_text(&text, false, &[]), max)).to_owned();
    if !cleaned.is_empty() {
        match guard_reason(ground, &cleaned) {
            None => return Ok(cleaned),
            Some(reason) => {
                if let Some(label) = strict_label {
                    return Err(Error::new(format!("Invalid learned skill {label} ({reason}).")));
                }
            }
        }
    } else if let Some(label) = strict_label {
        return Err(Error::new(format!("Give a non-empty {label}.")));
    }
    let fallback = js::trim(js::head(&scrub_text(fallback, false, &[]), max)).to_owned();
    Ok(if fallback.is_empty() { "Learned skill review criterion".to_owned() } else { fallback })
}

/// What the first measure of a learned skill is made from. A field the review gave is `Some`.
#[derive(Default)]
pub struct MeasureInput<'a> {
    pub ground: Option<&'a dyn Ground>,
    pub bot_id: Option<&'a str>,
    pub skill: Value,
    pub signals: Vec<Value>,
    pub pattern: String,
    pub watch: String,
    pub proxy: Option<Value>,
    pub success_criterion: Option<Value>,
    pub window_days: Option<Value>,
    pub rationale: Option<Value>,
    pub evidence: Option<Value>,
    pub now: i64,
}

/// Builds the first §9 `measure` when a review creates a learned skill.
pub fn build_initial_skill_measure(input: &MeasureInput) -> Result<Value> {
    let days = match &input.window_days {
        None => Some(DEFAULT_REVIEW_WINDOW_DAYS),
        Some(value) => {
            Some(js::to_number(value)).filter(|days| days.is_finite() && days.fract() == 0.0).map(|days| days as i64).or(Some(DEFAULT_REVIEW_WINDOW_DAYS))
        }
    };
    let days = days.filter(|days| (1..=365).contains(days)).ok_or_else(|| Error::new("windowDays must be a whole number from 1 to 365."))?;
    let mut explicit = Vec::new();
    if let Some(evidence) = &input.evidence {
        let Some(list) = evidence.as_array() else { return Err(Error::new("evidence must be a list of sources.")) };
        for item in list {
            if let Err(reason) = validate_source_structure(item, input.bot_id) {
                return Err(Error::new(format!("Invalid skill evidence ({reason}).")));
            }
            if input.ground.is_some()
                && let Err(reason) = validate_source(input.ground, item, &SourceOptions::default())
            {
                return Err(Error::new(format!("Invalid skill evidence ({reason}).")));
            }
            explicit.push(item.clone());
        }
    }
    let from_signals = collect_signal_evidence(input.ground, input.bot_id, &input.signals, 6);
    let merged = dedupe_evidence(&[explicit, from_signals].concat(), MAX_EVIDENCE_ITEMS);
    let name = match input.skill.at("name") {
        Value::Null => "skill".to_owned(),
        other => js::string(other),
    };
    let default_proxy = if !input.watch.is_empty() {
        format!("watch:{}", js::trim(&input.watch))
    } else if !input.pattern.is_empty() {
        format!("friction:{}", js::trim(&input.pattern))
    } else {
        format!("friction-rate:{name}")
    };
    let proxy = guarded_text(
        input.ground,
        input.proxy.as_ref().unwrap_or(&Value::from(default_proxy)),
        &format!("friction-rate:{name}"),
        240,
        input.proxy.as_ref().map(|_| "proxy"),
    )?;
    let default_criterion = format!("Lower matching friction rate over {days} days (at least {} turns)", js::number(MIN_REVIEW_TURNS));
    let criterion = guarded_text(
        input.ground,
        input.success_criterion.as_ref().unwrap_or(&Value::from(default_criterion.clone())),
        &default_criterion,
        300,
        input.success_criterion.as_ref().map(|_| "successCriterion"),
    )?;
    let default_rationale = if merged.is_empty() {
        format!("Created during self-improvement review to address recurring friction for {name}.")
    } else {
        format!("Created from {} owner friction signal{} during self-improvement review.", merged.len(), if merged.len() == 1 { "" } else { "s" })
    };
    let rationale = guarded_text(
        input.ground,
        input.rationale.as_ref().unwrap_or(&Value::from(default_rationale)),
        "Created during self-improvement review.",
        600,
        input.rationale.as_ref().map(|_| "rationale"),
    )?;
    let measure = json!({
        "evidence": merged,
        "proxy": proxy,
        "successCriterion": criterion,
        "windowDays": days,
        "reviewAfter": time::iso(input.now + days * DAY),
        "status": "trial",
        "rationale": rationale,
    });
    validate_skill_measure(&measure, input.ground, input.bot_id, None, Check::Patch)
        .map_err(|reason| Error::new(format!("Invalid learned skill measure ({reason}).")))
}

fn stem(word: &str) -> String {
    let (n, ends) = (word.len(), |suffix: &str| word.ends_with(suffix));
    if n > 5 && ends("ing") {
        word[..n - 3].to_owned()
    } else if n > 4 && (ends("ed") || ends("es")) {
        word[..n - 2].to_owned()
    } else if n > 3 && ends("s") && !ends("ss") {
        word[..n - 1].to_owned()
    } else {
        word.to_owned()
    }
}

static TIMEZONES: LazyLock<Regex> = LazyLock::new(|| re(r"timezones?\b", "g"));
static NOT_ALNUM: LazyLock<Regex> = LazyLock::new(|| re(r"[^a-z0-9]+", "g"));

fn tokenize(text: &Value) -> HashSet<String> {
    let lowered = if text.is_null() { String::new() } else { js::string(text) }.to_lowercase();
    let lowered = crate::jsre::replace_all(&TIMEZONES, &lowered, "time zone");
    let raw = crate::jsre::replace_all(&NOT_ALNUM, &lowered, " ");
    let mut tokens = HashSet::new();
    for part in js::trim(&raw).split(' ').filter(|part| !part.is_empty()) {
        if part.len() < 2 || STOP_WORDS.contains(&part) {
            continue;
        }
        let stemmed = stem(part);
        if stemmed.len() >= 2 && !STOP_WORDS.contains(&stemmed.as_str()) {
            tokens.insert(stemmed);
        }
    }
    tokens
}

fn shared(a: &HashSet<String>, b: &HashSet<String>) -> usize {
    a.iter().filter(|token| b.contains(*token)).count()
}

fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let both = shared(a, b);
    let union = a.len() + b.len() - both;
    if union > 0 { both as f64 / union as f64 } else { 0.0 }
}

fn overlap(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    let least = a.len().min(b.len());
    if least == 0 { 0.0 } else { shared(a, b) as f64 / least as f64 }
}

/// How alike two learned skills are, by their name, description and instructions.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Similarity {
    pub combined: f64,
    pub all_score: f64,
    pub name_score: f64,
    pub desc_score: f64,
    pub body_score: f64,
    pub body_overlap: f64,
    pub is_near_duplicate: bool,
}

pub fn skill_similarity(a: &Value, b: &Value) -> Similarity {
    let (name_a, name_b) = (tokenize(a.at("name")), tokenize(b.at("name")));
    let (desc_a, desc_b) = (tokenize(a.at("description")), tokenize(b.at("description")));
    let (body_a, body_b) = (tokenize(a.at("instructions")), tokenize(b.at("instructions")));
    let all_a: HashSet<String> = name_a.iter().chain(&desc_a).chain(&body_a).cloned().collect();
    let all_b: HashSet<String> = name_b.iter().chain(&desc_b).chain(&body_b).cloned().collect();
    let (name_score, desc_score, body_score, all_score) =
        (jaccard(&name_a, &name_b), jaccard(&desc_a, &desc_b), jaccard(&body_a, &body_b), jaccard(&all_a, &all_b));
    let (body_overlap, desc_overlap) = (overlap(&body_a, &body_b), overlap(&desc_a, &desc_b));
    let combined = 0.25 * name_score + 0.35 * desc_score + 0.4 * body_score;
    let is_near_duplicate = combined >= 0.42
        || all_score >= 0.45
        || (desc_score >= 0.5 && body_overlap >= 0.45)
        || (desc_overlap >= 0.65 && body_score >= 0.35)
        || (body_overlap >= 0.7 && body_a.len().min(body_b.len()) >= 6);
    Similarity { combined, all_score, name_score, desc_score, body_score, body_overlap, is_near_duplicate }
}

/// The closest active near-duplicate of a skill, with another name.
pub fn find_near_duplicate_skill(candidate: &Value, skills: &[Value]) -> Option<Value> {
    if !truthy(candidate) {
        return None;
    }
    let mut best: Option<(f64, &Value)> = None;
    let active: Vec<&Value> = skills.iter().filter(|skill| is_active(skill)).collect();
    for existing in active {
        if !existing.truthy("name") || existing.at("name") == candidate.at("name") {
            continue;
        }
        let similarity = skill_similarity(candidate, existing);
        if !similarity.is_near_duplicate {
            continue;
        }
        let rank = similarity.combined.max(similarity.all_score);
        if best.is_none_or(|(score, _)| rank > score) {
            best = Some((rank, existing));
        }
    }
    best.map(|(_, skill)| skill.clone())
}

fn normalize_line(line: &str) -> String {
    let lowered = line.to_lowercase();
    // `^\s*(?:[-*+]|\d+[.)])\s+`
    let rest = js::trim_start(&lowered);
    let marker = rest.strip_prefix(['-', '*', '+']).or_else(|| {
        let digits = rest.trim_start_matches(|c: char| c.is_ascii_digit());
        (digits.len() < rest.len()).then(|| digits.strip_prefix(['.', ')'])).flatten()
    });
    let body = match marker {
        Some(after) if after.chars().next().is_some_and(js::is_space) => js::trim_start(after),
        _ => rest,
    };
    js::trim(&crate::jsre::replace_all(&NOT_ALNUM, body, " ")).to_owned()
}

/// The size limits of a learned skill.
#[derive(Clone, Copy, Debug)]
pub struct SkillLimits {
    pub description: usize,
    pub lines: usize,
    pub bytes: usize,
}

fn newlines(text: &str) -> String {
    text.replace("\r\n", "\n")
}

/// Merges a near-duplicate candidate into an existing active skill: the name and `at` stay, the
/// instructions are merged within the limits, the evidence is deduplicated, and `updatedAt` moves on.
pub fn merge_learned_skill(
    existing: &Value,
    candidate: &Value,
    incoming: Option<&Value>,
    limits: SkillLimits,
    now: i64,
    ground: Option<&dyn Ground>,
) -> Result<Value> {
    let candidate_description = candidate.text("description").unwrap_or_default();
    let existing_description = if existing.at("description").is_null() { String::new() } else { js::string(existing.at("description")) };
    let description = if truthy(candidate.at("description")) && js::len(candidate_description) > js::len(&existing_description) {
        js::head(candidate_description, limits.description).to_owned()
    } else if !existing_description.is_empty() {
        existing_description
    } else {
        candidate_description.to_owned()
    };
    let lines_of = |value: &Value| {
        js::trim(&newlines(&if value.is_null() { String::new() } else { js::string(value) })).split('\n').map(str::to_owned).collect::<Vec<_>>()
    };
    let existing_lines = lines_of(existing.at("instructions"));
    let candidate_lines = lines_of(candidate.at("instructions"));
    let mut seen: HashSet<String> = existing_lines.iter().map(|line| normalize_line(line)).filter(|line| !line.is_empty()).collect();
    let mut extra = Vec::new();
    for line in &candidate_lines {
        let norm = normalize_line(line);
        if norm.is_empty() || !seen.insert(norm) {
            continue;
        }
        extra.push(line.clone());
    }
    let mut instructions = js::trim(&existing_lines.join("\n")).to_owned();
    if !extra.is_empty() {
        let combined: String = std::iter::once(instructions.clone()).chain(extra).filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
        let raw = candidate.at("instructions");
        let raw_text = if raw.is_null() { "null".to_owned() } else { js::string(raw) };
        if combined.split('\n').count() <= limits.lines && combined.len() <= limits.bytes {
            instructions = combined;
        } else if candidate_lines.len() <= limits.lines && raw_text.len() <= limits.bytes {
            instructions = js::trim(&newlines(&raw_text)).to_owned();
        }
    }
    let mut next = existing.get("measure").filter(|measure| truthy(measure)).cloned();
    if let Some(incoming) = incoming {
        match &mut next {
            None => next = Some(incoming.clone()),
            Some(measure) => {
                let both: Vec<Value> = measure.list("evidence").iter().chain(incoming.list("evidence")).cloned().collect();
                measure.put_field("evidence", Value::Array(dedupe_evidence(&both, MAX_EVIDENCE_ITEMS)));
                for key in ["proxy", "successCriterion"] {
                    if !measure.truthy(key) && incoming.truthy(key) {
                        measure.put_field(key, incoming.at(key).clone());
                    }
                }
                if !measure.truthy("windowDays") {
                    let days = if incoming.truthy("windowDays") { incoming.at("windowDays").clone() } else { json!(DEFAULT_REVIEW_WINDOW_DAYS) };
                    measure.put_field("windowDays", days);
                }
                if !measure.truthy("reviewAfter") {
                    measure.put_field("reviewAfter", incoming.at("reviewAfter").clone());
                }
                if !measure.truthy("status") || measure.text("status") == Some("retired") {
                    measure.put_field("status", "trial".into());
                }
                let note = format!("Merged related skill \"{}\" into \"{}\".", js::string(candidate.at("name")), js::string(existing.at("name")));
                let rationale = guarded_text(ground, &Value::from(note), "Merged near-duplicate skill during review.", 600, None)?;
                measure.put_field("rationale", rationale.into());
            }
        }
    }
    let mut out = Map::new();
    out.insert("name".into(), existing.at("name").clone());
    out.insert("description".into(), description.into());
    out.insert("instructions".into(), instructions.into());
    out.insert("at".into(), if existing.at("at").is_null() { time::iso(now).into() } else { existing.at("at").clone() });
    out.insert("updatedAt".into(), next_skill_updated_at(existing, now).into());
    if let Some(measure) = next {
        out.insert("measure".into(), measure);
    }
    Ok(Value::Object(out))
}

trait PutField {
    fn put_field(&mut self, key: &str, value: Value);
}

impl PutField for Value {
    fn put_field(&mut self, key: &str, value: Value) {
        if let Some(map) = self.as_object_mut() {
            map.insert(key.to_owned(), value);
        }
    }
}

fn safe_compile(pattern: &Value) -> Option<Regex> {
    let trimmed = js::trim(pattern.as_str()?);
    if trimmed.is_empty() || js::len(trimmed) > 200 {
        return None;
    }
    try_re(trimmed, "i").ok()
}

/// The pattern a learned skill watches for: the one of its change in the ledger, else one its proxy names.
pub struct Watch {
    pub regex: Option<Regex>,
    pub pattern: Option<String>,
}

static WATCH_PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"^watch:(.+)$", "i"));
static SLASHED: LazyLock<Regex> = LazyLock::new(|| re(r"/([^/\n]{1,180})/", ""));
static FRICTION_PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:friction|correction|tool_failure|error):(.+)$", "i"));

pub fn extract_watch_for_skill(skill: &Value, ledger: &[Value]) -> Watch {
    let target = format!("skill:{}", if skill.at("name").is_null() { "undefined".to_owned() } else { js::string(skill.at("name")) });
    for change in ledger.iter().rev() {
        if change.text("target") == Some(target.as_str())
            && let Some(watch) = change.text("watch").filter(|watch| !js::trim(watch).is_empty())
            && let Some(regex) = safe_compile(&Value::from(watch))
        {
            return Watch { regex: Some(regex), pattern: Some(js::trim(watch).to_owned()) };
        }
    }
    let proxy = skill.at("measure").text("proxy").map(js::trim).unwrap_or_default();
    if !proxy.is_empty() {
        let group = |pattern: &Regex| pattern.captures(proxy).ok().flatten().and_then(|found| found.get(1)).map(|found| found.as_str().to_owned());
        if let Some(raw) = group(&WATCH_PREFIX)
            && let Some(regex) = safe_compile(&Value::from(raw.as_str()))
        {
            return Watch { regex: Some(regex), pattern: Some(js::trim(&raw).to_owned()) };
        }
        if let Some(raw) = group(&SLASHED)
            && let Some(regex) = safe_compile(&Value::from(raw.as_str()))
        {
            return Watch { regex: Some(regex), pattern: Some(raw) };
        }
        if let Some(raw) = group(&FRICTION_PREFIX) {
            let raw = js::trim(&raw).to_owned();
            let escaped: String = raw.chars().flat_map(|c| if ".*+?^${}()|[]\\".contains(c) { vec!['\\', c] } else { vec![c] }).collect();
            if let Some(regex) = safe_compile(&Value::from(escaped.as_str())) {
                return Watch { regex: Some(regex), pattern: Some(raw) };
            }
        }
    }
    Watch { regex: None, pattern: None }
}

fn format_rate(rate: Option<f64>) -> String {
    rate.map_or_else(|| "n/a".to_owned(), |rate| format!("{}/100", js::fixed(rate, 1)))
}

/// How a learned skill is judged by what its proxy measured.
pub struct Evaluation {
    pub verdict: &'static str,
    pub reason: String,
    pub summary: String,
    pub value: Value,
}

/// Evaluates a learned skill's proxy from the friction ledger: the same windows and judgment as a change.
pub fn evaluate_learned_skill(skill: &Value, signals: &[Value], turns: &Value, ledger: &[Value], now: i64, min_turns: f64) -> Evaluation {
    let window_days = json::whole(skill.at("measure").at("windowDays")).unwrap_or(DEFAULT_REVIEW_WINDOW_DAYS);
    let window_ms = (window_days * DAY) as f64;
    let watch = extract_watch_for_skill(skill, ledger);
    let review_ms = skill.at("measure").text("reviewAfter").and_then(time::parse).map(|ms| ms as f64);
    let at_ms = skill.text("at").and_then(time::parse).map(|ms| ms as f64);
    let now = now as f64;
    let mut anchor = if skill.at("measure").text("status") == Some("trial") && review_ms.is_some() {
        review_ms.unwrap_or_default() - window_ms
    } else if let Some(at) = at_ms {
        at
    } else if let Some(review) = review_ms {
        review - window_ms
    } else {
        now - window_ms
    };
    if anchor > now {
        anchor = if at_ms.is_some_and(|at| at <= now) { at_ms.unwrap_or(now) } else { now };
    }
    let span = window_ms.max(now - anchor);
    let before = window_stats(signals, turns, anchor - span, anchor, watch.regex.as_ref());
    let after = window_stats(signals, turns, anchor, now, watch.regex.as_ref());
    let (verdict, reason) = judge(&before, &after, watch.regex.is_some(), min_turns);
    let watched = watch.regex.is_some();
    let rates = |window: &Window| if watched { window.watched_rate } else { window.rate };
    let counts = |window: &Window| if watched { window.watched.unwrap_or(0) } else { window.friction };
    let (before_rate, after_rate, before_count, after_count) = (rates(&before), rates(&after), counts(&before), counts(&after));
    let summary = if verdict == "wait" {
        format!("{}/{} turns since start", js::number(after.turns), js::number(min_turns))
    } else if before.turns == 0.0 {
        format!("{after_count} matching signal{} in {} turns", if after_count == 1 { "" } else { "s" }, js::number(after.turns))
    } else {
        format!("{} -> {} ({} turns)", format_rate(before_rate), format_rate(after_rate), js::number(after.turns))
    };
    let rate = |value: Option<f64>| value.map_or(Value::Null, json::number);
    let trend = json!({
        "verdict": verdict,
        "reason": reason,
        "metric": if watched { "watched" } else { "friction" },
        "beforeRate": rate(before_rate),
        "afterRate": rate(after_rate),
        "beforeCount": before_count,
        "afterCount": after_count,
        "beforeTurns": json::number(before.turns),
        "afterTurns": json::number(after.turns),
        "minTurns": json::number(min_turns),
        "summary": summary,
    });
    let value = json!({
        "verdict": verdict,
        "reason": reason,
        "metric": if watched { "watched" } else { "friction" },
        "windowDays": window_days,
        "anchorAt": time::iso(anchor as i64),
        "before": before.to_value(),
        "after": after.to_value(),
        "trend": trend,
    });
    Evaluation { verdict, reason, summary, value }
}

/// Turns `measure.evidence` into what the inspector links to.
pub fn resolve_evidence_links(ground: &dyn Ground, evidence: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for item in evidence {
        if !item.is_object() {
            continue;
        }
        let mut link = Map::new();
        let mut put = |key: &str, value: Value| {
            link.insert(key.to_owned(), value);
        };
        // A field the source doesn't have is absent from the link, and reads "undefined" in a label.
        let copy = |key: &str| item.get(key).cloned();
        let word = |key: &str| item.get(key).map_or_else(|| "undefined".to_owned(), js::string);
        match item.text("type") {
            Some("chat") => match resolve_chat_source(ground, item) {
                Ok(found) => {
                    put("type", "chat".into());
                    if let Some(id) = copy("chatId") {
                        put("chatId", id);
                    }
                    put("chatTitle", found.chat.title.clone().filter(|title| !title.is_empty()).unwrap_or_else(|| "Chat".to_owned()).into());
                    put("message", json!(found.index));
                    put("messageTime", found.message.time.map_or_else(|| item.at("messageTime").clone(), Value::from));
                    if let Some(bot) = copy("botId") {
                        put("botId", bot);
                    }
                    if item.truthy("runId") {
                        put("runId", item.at("runId").clone());
                    }
                    put("available", true.into());
                }
                Err(_) => {
                    let shown = item.text("chatId").and_then(|id| ground.chat(id)).filter(|chat| is_owner_only_chat(ground, chat));
                    put("type", "chat".into());
                    if let Some(id) = copy("chatId") {
                        put("chatId", id);
                    }
                    if let Some(chat) = shown {
                        put("chatTitle", chat.title.clone().filter(|title| !title.is_empty()).unwrap_or_else(|| "Chat".to_owned()).into());
                    }
                    for key in ["message", "messageTime", "botId"] {
                        if let Some(value) = copy(key) {
                            put(key, value);
                        }
                    }
                    if item.truthy("runId") {
                        put("runId", item.at("runId").clone());
                    }
                    put("available", false.into());
                    put("status", "no longer in the chat".into());
                }
            },
            Some("tool") => {
                put("type", "tool".into());
                put("label", format!("{} ({})", word("tool"), word("evidenceId")).into());
                put("available", false.into());
            }
            Some("import") => {
                let file = item.filled("file").map(|file| format!(" / {file}")).unwrap_or_default();
                let line = json::whole(item.at("line")).map(|line| format!(":{line}")).unwrap_or_default();
                put("type", "import".into());
                put("label", format!("Import: {}{file}{line}", word("provider")).into());
                put("available", false.into());
            }
            Some("legacy") => {
                put("type", "legacy".into());
                put("label", format!("{}:{}", word("file"), word("line")).into());
                put("available", false.into());
            }
            Some("derived") => {
                let refs: Vec<&str> = item.list("from").iter().filter_map(Value::as_str).filter(|reference| !reference.is_empty()).collect();
                let label = if refs.len() <= 2 {
                    format!("Derived from {}", if refs.is_empty() { "entries".to_owned() } else { refs.join(", ") })
                } else {
                    format!("Derived from {} (+{})", refs[..2].join(", "), refs.len() - 2)
                };
                put("type", "derived".into());
                put("label", label.into());
                put("available", false.into());
            }
            _ => continue,
        }
        out.push(Value::Object(link));
    }
    out
}

/// True when a learned skill is active and its `measure.reviewAfter` has passed.
pub fn is_skill_due_for_review(skill: &Value, now: i64) -> bool {
    if !is_active(skill) {
        return false;
    }
    let Some(after) = skill.at("measure").text("reviewAfter").filter(|text| !js::trim(text).is_empty()) else { return false };
    time::parse(after).is_some_and(|ms| ms <= now)
}

/// What the daily `skills-review` pass answers: no files, and the operations on each skill's measure.
pub struct ReviewRun {
    pub operations: Vec<Value>,
    pub summary: Option<String>,
}

/// How the pass is registered with upkeep: it uses no model and no tools.
pub const REVIEW_PASS_ID: &str = "skills-review";

/// Whether the bot has a learned skill whose review is due.
pub fn review_due(skills: &[Value], now: i64) -> bool {
    skills.iter().any(|skill| is_skill_due_for_review(skill, now))
}

/// Judges each due skill: kept, retired, or the review extended while there are not enough turns.
pub fn review_run(
    ground: Option<&dyn Ground>,
    bot_id: &str,
    skills: &[Value],
    signals: &[Value],
    turns: &Value,
    ledger: &[Value],
    now: i64,
) -> Result<ReviewRun> {
    let due: Vec<&Value> = skills.iter().filter(|skill| is_skill_due_for_review(skill, now)).collect();
    if due.is_empty() {
        return Ok(ReviewRun { operations: Vec::new(), summary: None });
    }
    let (mut kept, mut retired, mut extended) = (0, 0, 0);
    let mut operations = Vec::new();
    for skill in due {
        let current = skill.at("measure");
        let result = evaluate_learned_skill(skill, signals, turns, ledger, now, MIN_REVIEW_TURNS);
        let window_days = json::whole(current.at("windowDays")).unwrap_or(DEFAULT_REVIEW_WINDOW_DAYS);
        let mut next = current.clone();
        let mut set = |key: &str, value: Value| next.put_field(key, value);
        match result.verdict {
            "keep" => {
                set("status", "kept".into());
                set("reviewAfter", time::iso(now + (window_days * 3).max(KEPT_RECHECK_WINDOW_DAYS) * DAY).into());
                let said = format!("Kept after {window_days}d review: {} ({}).", result.reason, result.summary);
                set("rationale", guarded_text(ground, &Value::from(said), "Kept after review window.", 600, None)?.into());
                kept += 1;
            }
            "revert" => {
                set("status", "retired".into());
                let said = format!("Retired after {window_days}d review: {} ({}).", result.reason, result.summary);
                set("rationale", guarded_text(ground, &Value::from(said), "Retired after missing review criterion.", 600, None)?.into());
                retired += 1;
            }
            _ => {
                set("status", if current.text("status") == Some("kept") { "kept" } else { "trial" }.into());
                set("reviewAfter", time::iso(now + window_days * DAY).into());
                let said = format!("Extended review by {window_days}d: {}.", result.reason);
                set("rationale", guarded_text(ground, &Value::from(said), "Extended review window pending more turns.", 600, None)?.into());
                extended += 1;
            }
        }
        operations.push(json!({
            "kind": "skill-measure",
            "botId": bot_id,
            "id": skill.at("name"),
            "expectedUpdatedAt": skill_concurrency_token(skill),
            "patch": {"measure": next},
            "inverse": {"measure": current},
        }));
    }
    let mut parts = Vec::new();
    for (count, word) in [(kept, "kept"), (retired, "retired"), (extended, "extended")] {
        if count > 0 {
            parts.push(format!("{count} {word}"));
        }
    }
    let said = format!("Reviewed {} learned skill{} ({}).", operations.len(), if operations.len() == 1 { "" } else { "s" }, parts.join(", "));
    Ok(ReviewRun { summary: Some(js::head(&said, 140).to_owned()), operations })
}

/// The failure of a memory call as an error in words.
pub fn failed(failure: Failure) -> Error {
    Error::new(failure)
}

/// A learned skill's size: SKILL.md only, about 80 lines.
pub const SKILL_LIMITS: SkillLimits = SkillLimits { description: 600, lines: 80, bytes: 8 * 1024 };

static SKILL_NAME: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[a-z0-9][a-z0-9-]{0,63}$").unwrap_or_else(|_| unreachable!("a fixed pattern")));
static HIDDEN: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]").unwrap_or_else(|_| unreachable!("a fixed pattern")));
static USE_FIRST: LazyLock<Regex> = LazyLock::new(|| re(r"^use\b", "i"));

/// Whether text has a control or invisible character.
pub fn has_hidden(text: &str) -> bool {
    HIDDEN.is_match(text)
}

/// A learned skill as the retro wrote it, checked: a portable name, a description that says when to use it, and plain
/// instructions within the limits, with no front matter of their own (so no allowed-tools, command or other header).
/// Gives `{ name, description, instructions }` scrubbed, or says why not.
pub fn learned_skill_text(args: &Value) -> Result<Value> {
    let name = args
        .text("name")
        .filter(|name| SKILL_NAME.is_match(name))
        .ok_or_else(|| Error::new("Name the skill with lowercase letters, numbers and dashes (up to 64)."))?;
    let description =
        args.text("description").filter(|text| !js::trim(text).is_empty()).ok_or_else(|| Error::new("Give a description that says when to use the skill."))?;
    let desc = js::one_line(description);
    if js::len(&desc) > SKILL_LIMITS.description {
        return Err(Error::new(format!("Keep the description under {} characters.", SKILL_LIMITS.description)));
    }
    if !crate::jsre::test(&USE_FIRST, &desc) {
        return Err(Error::new("Phrase the description as when to use the skill: start it with \"Use when…\" or \"Use for…\"."));
    }
    let instructions = args.text("instructions").filter(|text| !js::trim(text).is_empty()).ok_or_else(|| Error::new("Give the skill's instructions."))?;
    let body = js::trim(&instructions.replace("\r\n", "\n").replace('\r', "\n")).to_owned();
    if body.starts_with("---") {
        return Err(Error::new(
            "Give the instructions only. Botkins writes the name and description header; no other header (allowed-tools, command…) is allowed.",
        ));
    }
    if has_hidden(&desc) || has_hidden(&body.replace(['\t', '\n'], "")) {
        return Err(Error::new("The skill has a control or invisible character."));
    }
    if body.len() > SKILL_LIMITS.bytes {
        return Err(Error::new(format!("Keep the skill under {} KB.", SKILL_LIMITS.bytes / 1024)));
    }
    if body.split('\n').count() > SKILL_LIMITS.lines {
        return Err(Error::new(format!("Keep the skill under {} lines: the steps, the gotcha, and the check that proves it worked.", SKILL_LIMITS.lines)));
    }
    Ok(json!({"name": name, "description": crate::text::scrub(&desc), "instructions": crate::text::scrub(&body)}))
}

//! Who sees an entry, who may change it, and which log lines a forgotten entry hides. Follows
//! `memory-tier.mjs`: `canBotSeeEntry`, `canBotMutateEntry`, the corroboration rules, provenance
//! on import and the suppression index.

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use bk_base::{Json, JsonMut, Map, Value, js, json::truthy};
use bk_state::Bot;
use fancy_regex::Regex;
use unicode_normalization::UnicodeNormalization as _;

use crate::{
    files::read_erase_key_if_present,
    ground::Ground,
    guard::{continuity_text_hash, is_bot_id, normalize_continuity_text, resolve_chat_source},
    jsre::{re, test},
    val::{finite_at, integer_at, is_live_entry, list_has, str_at, strings_at},
};

fn opted_out_of_share(bot: Option<&Bot>) -> bool {
    let Some(bot) = bot else { return false };
    match bot.field("continuityShare").as_str() {
        Some("off") => return true,
        Some("on") => return false,
        _ => {}
    }
    bot.field("continuity").get("share").and_then(Value::as_bool) == Some(false)
}

/// Whether a bot may see an entry under the share setting and the bots' own opt-outs (§6.2, §6.3).
/// A sensitive entry is never shared between bots.
pub fn can_bot_see_entry(ws: &dyn Ground, bot_id: &str, entry: &Value) -> bool {
    if !entry.is_object() {
        return false;
    }
    let bots = entry.list("bots");
    if bots.iter().any(|b| b.as_str() == Some(bot_id)) {
        return true;
    }
    if str_at(entry, "sensitivity") == Some("sensitive") {
        return false;
    }
    let mode = ws.settings().get("continuityShare").filter(|mode| !mode.is_null()).and_then(Value::as_str).unwrap_or("off");
    if mode == "off" {
        return false;
    }
    if opted_out_of_share(ws.bot(bot_id)) {
        return false;
    }
    let any_source_shares = bots.is_empty() || bots.iter().any(|b| !opted_out_of_share(b.as_str().and_then(|id| ws.bot(id))));
    if !any_source_shares {
        return false;
    }
    match mode {
        "all" => true,
        "people" => matches!(entry.at("subject").text("type"), Some("person" | "group")),
        _ => false,
    }
}

/// Whether `by`, acting for a bot, may supersede or forget an entry. The owner may change what they
/// can see. A bot may change only what it owns.
pub fn can_bot_mutate_entry(ws: &dyn Ground, bot_id: &str, entry: &Value, by: &str) -> bool {
    if !entry.is_object() {
        return false;
    }
    if by == "owner" {
        return can_bot_see_entry(ws, bot_id, entry);
    }
    list_has(entry, "bots", bot_id)
}

/// Whether a bot is in the chat a source names, and may read its title and messages.
pub fn can_bot_read_source_chat(ws: &dyn Ground, bot_id: &str, source: &Value) -> bool {
    if !source.is_object() || str_at(source, "type") != Some("chat") {
        return true;
    }
    let chat_id = str_at(source, "chatId").unwrap_or_default();
    if bot_id.is_empty() || chat_id.is_empty() {
        return false;
    }
    let Some(chat) = ws.chat(chat_id) else { return false };
    if chat.bot_id == bot_id {
        return true;
    }
    if chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == bot_id)) {
        return true;
    }
    chat.field("members").as_object().is_some_and(|members| members.contains_key(bot_id))
}

const STOPWORDS: &[&str] = &[
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "being", "to", "of", "in", "on", "at", "for", "and", "or", "but", "not", "no", "my", "me", "i",
    "we", "our", "us", "you", "your", "they", "their", "them", "he", "him", "his", "she", "her", "hers", "it", "its", "that", "this", "these", "those", "with",
    "from", "by", "about", "as", "has", "have", "had", "do", "does", "did", "can", "will", "would", "should", "owner", "user",
];

fn is_stopword(word: &str) -> bool {
    STOPWORDS.contains(&word) || word == "person"
}

fn stem_token(token: &str) -> String {
    let len = token.len();
    if len <= 3 {
        return token.to_owned();
    }
    if token.ends_with("ies") && len > 4 {
        return format!("{}y", &token[..len - 3]);
    }
    if token.ends_with("es") && len > 4 {
        return token[..len - 2].to_owned();
    }
    if token.ends_with('s') && !token.ends_with("ss") && len > 3 {
        return token[..len - 1].to_owned();
    }
    token.to_owned()
}

static POSSESSIVE: LazyLock<Regex> = LazyLock::new(|| re(r"['’]s\b", "g"));
static NEGATION: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(?:no|not|never|don't|dont|doesn't|doesnt|didn't|didnt|won't|wont|can't|cant|cannot|dislike|hate|stop|stopped|quit|avoid)\b", "i"));
static OWNER_PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:the\s+)?(?:owner|user)\s+", ""));

fn content_tokens(text: &str) -> Vec<String> {
    let lowered: String = text.nfkc().collect::<String>().to_lowercase();
    let cleaned = POSSESSIVE.replace_all(&lowered, "").into_owned();
    let mut out: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut words: Vec<String> = Vec::new();
    for c in cleaned.chars().chain(std::iter::once(' ')) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            word.push(c);
        } else if !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
    }
    for word in words {
        if word.len() < 2 || is_stopword(&word) {
            continue;
        }
        let stemmed = stem_token(&word);
        if stemmed.is_empty() || is_stopword(&stemmed) {
            continue;
        }
        if !out.contains(&stemmed) {
            out.push(stemmed);
        }
    }
    out
}

/// Whether the owner's own message says what a fact says.
pub fn owner_message_corroborates_fact(owner_text: &str, fact_text: &str) -> bool {
    let msg_norm = normalize_continuity_text(owner_text);
    let fact_norm = normalize_continuity_text(fact_text);
    let fact_norm = OWNER_PREFIX.replace(&fact_norm, "").into_owned();
    if msg_norm.is_empty() || fact_norm.is_empty() {
        return false;
    }
    if test(&NEGATION, &msg_norm) != test(&NEGATION, &fact_norm) {
        return false;
    }
    if msg_norm.contains(&fact_norm) {
        return true;
    }
    let fact_tokens = content_tokens(fact_text);
    if fact_tokens.is_empty() {
        return false;
    }
    let msg_tokens: HashSet<String> = content_tokens(owner_text).into_iter().collect();
    let matched = fact_tokens.iter().filter(|token| msg_tokens.contains(*token)).count();
    let required = if fact_tokens.len() <= 3 { fact_tokens.len() } else { (fact_tokens.len() as f64 * 0.8).ceil() as usize };
    matched >= required
}

/// What a caller may do to the owners of an entry that is already there.
pub struct Joining<'a> {
    pub actor_by: &'a str,
    pub skip_source_check: bool,
}

/// Whether a bot may join the owners of an entry that holds the same fact.
pub fn can_grant_co_ownership(ws: &dyn Ground, bot_id: &str, existing: &Value, candidate: &Value, joining: &Joining) -> bool {
    let actor = joining.actor_by;
    if actor == "owner" {
        return true;
    }
    let source = candidate.at("source");
    let source_type = source.text("type");
    if actor == "import" && source_type == Some("import") && source.at("reviewed") == &Value::Bool(true) {
        return true;
    }
    if actor.starts_with("upkeep:") {
        if !source.is_object() {
            return false;
        }
        if source_type == Some("chat") {
            return can_bot_read_source_chat(ws, bot_id, source);
        }
        return matches!(source_type, Some("derived" | "legacy" | "import"));
    }
    if joining.skip_source_check {
        return false;
    }
    if source_type != Some("chat") || !can_bot_read_source_chat(ws, bot_id, source) {
        return false;
    }
    if existing.at("source").text("type") == Some("chat") && existing.at("source").get("chatId") == source.get("chatId") {
        return false;
    }
    let Ok(resolved) = resolve_chat_source(ws, source) else { return false };
    owner_message_corroborates_fact(resolved.message.text.as_deref().unwrap_or_default(), str_at(candidate, "text").unwrap_or_default())
}

/// Maps of ids a transfer moved.
#[derive(Default)]
pub struct Transfer<'a> {
    pub source_bot_id: Option<&'a str>,
    pub target_bot_id: Option<&'a str>,
    pub chat_ids: Option<&'a HashMap<String, String>>,
    pub run_ids: Option<&'a HashMap<String, String>>,
}

/// An entry with its bot, chat and run ids carried over a transfer. A chat or run that did not move
/// is marked `unmoved` and its ids go, so it never points at an unrelated chat or run.
pub fn remap_continuity_entry_provenance(entry: &Value, transfer: &Transfer) -> Result<Value, String> {
    if !entry.is_object() {
        return Ok(entry.clone());
    }
    let mut copy = entry.clone();
    let target = match transfer.target_bot_id.filter(|id| !id.is_empty()) {
        Some(id) => Some(crate::files::safe_bot_id(id)?),
        None => None,
    };
    if let (Some(target), Some(_)) = (target, copy.get("bots").and_then(Value::as_array)) {
        let mut mapped: Vec<Value> = Vec::new();
        for bot in copy.list("bots") {
            let next = match (transfer.source_bot_id, bot.as_str()) {
                (Some(source), Some(b)) if b == source => Some(target),
                (_, Some(b)) => Some(b),
                _ => None,
            };
            if let Some(next) = next.filter(|next| !next.is_empty())
                && !mapped.iter().any(|m| m.as_str() == Some(next))
            {
                mapped.push(Value::String(next.to_owned()));
            }
        }
        copy.put("bots", if mapped.is_empty() { vec![Value::String(target.to_owned())] } else { mapped });
    }
    if copy.get("source").is_some_and(|s| s.is_object()) {
        let mut src: Map = copy.at("source").as_object().cloned().unwrap_or_default();
        if let (Some(target), Some(source)) = (target, transfer.source_bot_id.filter(|s| !s.is_empty()))
            && src.get("botId").and_then(Value::as_str) == Some(source)
        {
            src.insert("botId".to_owned(), Value::String(target.to_owned()));
        }
        let chat_of = |id: &str| transfer.chat_ids.and_then(|ids| ids.get(id));
        let run_of = |id: &str| transfer.run_ids.and_then(|ids| ids.get(id));
        let chat_id = src.get("chatId").and_then(Value::as_str).map(str::to_owned);
        let run_id = src.get("runId").and_then(Value::as_str).map(str::to_owned);
        if src.get("type").and_then(Value::as_str) == Some("chat") {
            let unmoved = truthy(src.get("unmoved").unwrap_or(&Value::Null));
            let mapped_chat = chat_id.as_deref().and_then(chat_of).cloned();
            if unmoved || mapped_chat.is_none() {
                src.shift_remove("chatId");
                src.shift_remove("runId");
                src.insert("unmoved".to_owned(), Value::Bool(true));
            } else if let Some(mapped) = mapped_chat {
                src.insert("chatId".to_owned(), Value::String(mapped));
                src.shift_remove("unmoved");
            }
            if !truthy(src.get("unmoved").unwrap_or(&Value::Null)) && run_id.is_some() {
                match run_id.as_deref().and_then(run_of) {
                    Some(mapped) => {
                        src.insert("runId".to_owned(), Value::String(mapped.clone()));
                    }
                    None => {
                        src.shift_remove("runId");
                    }
                }
            }
        } else {
            let mut unmoved = truthy(src.get("unmoved").unwrap_or(&Value::Null));
            if let Some(chat_id) = chat_id.as_deref() {
                match chat_of(chat_id) {
                    Some(mapped) if !unmoved => {
                        src.insert("chatId".to_owned(), Value::String(mapped.clone()));
                    }
                    _ => {
                        src.shift_remove("chatId");
                        unmoved = true;
                    }
                }
            }
            if let Some(run_id) = run_id.as_deref() {
                match run_of(run_id) {
                    Some(mapped) if !unmoved => {
                        src.insert("runId".to_owned(), Value::String(mapped.clone()));
                    }
                    _ => {
                        src.shift_remove("runId");
                        unmoved = true;
                    }
                }
            }
            if unmoved {
                src.shift_remove("chatId");
                src.shift_remove("runId");
                src.insert("unmoved".to_owned(), Value::Bool(true));
            }
        }
        copy.put("source", Value::Object(src));
    }
    Ok(copy)
}

/// The key that ties a log line to a bank entry made from the same source.
pub fn entry_source_key(entry: &Value) -> Option<String> {
    let src = entry.get("source").filter(|s| s.is_object())?;
    let norm = match str_at(entry, "text") {
        Some(text) if !text.is_empty() => normalize_continuity_text(text),
        _ => String::new(),
    };
    let src_type = src.text("type");
    let chat_id = src.text("chatId").filter(|id| !id.is_empty());
    if src_type == Some("chat")
        && let (Some(chat_id), Some(message)) = (chat_id, integer_at(src, "message"))
    {
        return if norm.is_empty() { None } else { Some(format!("chat:{chat_id}:{message}:{norm}")) };
    }
    if src_type == Some("import")
        && let (Some(provider), Some(import_id)) = (src.text("provider").filter(|p| !p.is_empty()), src.text("importId").filter(|p| !p.is_empty()))
    {
        return Some(format!("import:{provider}:{import_id}:{norm}"));
    }
    if src_type == Some("legacy")
        && let (Some(file), Some(line)) = (src.text("file").filter(|f| !f.is_empty()), integer_at(src, "line"))
    {
        let bot = src.text("botId").unwrap_or_default();
        return Some(format!("legacy:{bot}:{file}:{line}:{norm}"));
    }
    None
}

/// What a forgotten entry took with it.
#[derive(Clone, Debug)]
pub struct Suppressed {
    pub tomb_at: f64,
    pub source: Value,
    pub reason: String,
}

/// The log lines that forgotten or erased bank entries hide from one bot.
#[derive(Default)]
pub struct Suppression {
    pub daily_ids: HashSet<String>,
    pub source_keys: HashSet<String>,
    pub norms: HashMap<String, Suppressed>,
    pub dropped_hashes: HashMap<String, Suppressed>,
    pub host_keys: Vec<String>,
    pub live_norms: HashSet<String>,
}

/// Builds the suppression index for a bot over the whole bank.
pub fn build_forgotten_suppression_index(all_bank: &[Value], bot_id: &str, ws: Option<&dyn Ground>) -> Suppression {
    let mut out = Suppression::default();
    if let Some(ws) = ws {
        let file_key = read_erase_key_if_present(ws.dir());
        if !file_key.is_empty() {
            out.host_keys.push(file_key);
        }
        let host = ws.host_id();
        if !host.is_empty() && !out.host_keys.iter().any(|k| k == host) {
            out.host_keys.push(host.to_owned());
        }
    }
    if out.host_keys.is_empty() {
        out.host_keys.push(String::new());
    }
    for rec in all_bank {
        if !is_live_entry(rec) {
            continue;
        }
        if list_has(rec, "bots", bot_id) || ws.is_some_and(|ws| can_bot_see_entry(ws, bot_id, rec)) {
            let norm = normalize_continuity_text(str_at(rec, "text").unwrap_or_default());
            if !norm.is_empty() {
                out.live_norms.insert(norm);
            }
        }
    }
    for rec in all_bank {
        let reason = rec.at("tombstone").text("reason");
        if reason != Some("forget") && reason != Some("erased") {
            continue;
        }
        let reason = reason.unwrap_or_default();
        let applies = list_has(rec, "bots", bot_id)
            || rec.at("source").text("botId") == Some(bot_id)
            || (rec.at("tombstone").text("by") == Some("owner")
                && str_at(rec, "sensitivity") != Some("sensitive")
                && ws.is_none_or(|ws| can_bot_see_entry(ws, bot_id, rec)));
        if !applies {
            continue;
        }
        let tomb_at = js::to_number(rec.at("tombstone").at("at"));
        let tomb_at = if tomb_at.is_nan() { 0.0 } else { tomb_at };
        let source = rec.get("source").cloned().unwrap_or(Value::Null);
        let info = Suppressed { tomb_at, source: source.clone(), reason: reason.to_owned() };
        if rec.at("source").text("type") == Some("derived") {
            for from in rec.at("source").list("from") {
                if let Some(id) = from.as_str().filter(|id| !id.is_empty()) {
                    out.daily_ids.insert(id.to_owned());
                }
            }
        }
        if let Some(key) = entry_source_key(rec) {
            out.source_keys.insert(key);
        }
        let norm = match str_at(rec, "text") {
            Some(text) if !text.is_empty() => normalize_continuity_text(text),
            _ => String::new(),
        };
        if !norm.is_empty() && (reason == "erased" || !out.live_norms.contains(&norm)) {
            match out.norms.get(&norm) {
                Some(prev) if tomb_at < prev.tomb_at => {}
                _ => {
                    out.norms.insert(norm, info.clone());
                }
            }
        }
        if let Some(hash) = rec.at("tombstone").text("droppedTextHash").filter(|h| !h.is_empty()) {
            out.dropped_hashes.insert(hash.to_owned(), info.clone());
        }
        if reason == "erased"
            && let Some(hash) = str_at(rec, "textHash").filter(|h| !h.is_empty())
        {
            out.dropped_hashes.insert(hash.to_owned(), info.clone());
        }
    }
    out
}

/// Whether a bot's log line is hidden by a forgotten or erased bank entry.
pub fn is_daily_entry_suppressed(day_entry: &Value, suppression: Option<&Suppression>) -> bool {
    let text = str_at(day_entry, "text");
    if !day_entry.is_object() || truthy(day_entry.at("tombstone")) || text.is_none_or(|text| js::trim(text).is_empty()) {
        return true;
    }
    let Some(suppression) = suppression else { return false };
    let text = text.unwrap_or_default();
    if str_at(day_entry, "id").is_some_and(|id| suppression.daily_ids.contains(id)) {
        return true;
    }
    if entry_source_key(day_entry).is_some_and(|key| suppression.source_keys.contains(&key)) {
        return true;
    }
    let newer_different_chat_message = |info: &Suppressed| -> bool {
        let src = day_entry.at("source");
        if src.text("type") != Some("chat") {
            return false;
        }
        let observed = ["observedAt", "createdAt"].iter().find_map(|key| day_entry.get(key).filter(|v| !v.is_null())).map_or(0.0, js::to_number);
        if observed <= info.tomb_at {
            return false;
        }
        if info.source.text("type") != Some("chat") {
            return true;
        }
        src.get("chatId") != info.source.get("chatId") || src.get("message") != info.source.get("message")
    };
    let norm = normalize_continuity_text(text);
    if !norm.is_empty()
        && let Some(info) = suppression.norms.get(&norm)
        && (info.reason == "erased" || !newer_different_chat_message(info))
    {
        return true;
    }
    if !suppression.dropped_hashes.is_empty() && !norm.is_empty() {
        for host_key in &suppression.host_keys {
            let hash = continuity_text_hash(text, host_key);
            if let Some(info) = suppression.dropped_hashes.get(&hash) {
                if info.reason == "erased" {
                    return true;
                }
                if !suppression.live_norms.contains(&norm) && !newer_different_chat_message(info) {
                    return true;
                }
            }
        }
    }
    false
}

/// The bots that could see an entry, with these and the entry's own.
pub fn bots_able_to_see_entry(ws: &dyn Ground, entry: &Value, extra: &[&str]) -> Vec<String> {
    let mut affected: Vec<String> = Vec::new();
    let mut add = |id: &str| {
        if is_bot_id(id) && !affected.iter().any(|a| a == id) {
            affected.push(id.to_owned());
        }
    };
    for id in extra {
        add(id);
    }
    for id in strings_at(entry, "bots") {
        add(&id);
    }
    for bot in ws.bots() {
        if can_bot_see_entry(ws, &bot.id, entry) {
            add(&bot.id);
        }
    }
    affected
}

/// The time of an entry's `createdAt` as a number, or zero.
pub fn created_at(entry: &Value) -> f64 {
    finite_at(entry, "createdAt").unwrap_or(0.0)
}

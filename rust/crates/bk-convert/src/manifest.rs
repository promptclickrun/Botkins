//! The counts and checksums of a bot bundle, and the check of what a target reports back.
//! Follows `computeBundleManifest` and `verifyTransferReceipt` in `node-convert.mjs`.
//!
//! The source computes the manifest before it sends; the target computes it again from what it
//! stored. Nothing is deleted at the source until the two agree, so every rule here decides what
//! counts as "the same bot".

use std::{cmp::Ordering, collections::HashMap};

use bk_base::{Json, JsonMut, Map, Value, js, json, json::truthy};

use crate::text::{CONVERT_SCHEMA_VERSION, MIGRATION_RECEIPT_VERSION, canonical_json, is_safe_goal_text_rel_path, locale_compare, sha256_hex, sha256_of};

/// `value ?? fallback`.
fn or(value: &Value, fallback: Value) -> Value {
    if value.is_null() { fallback } else { value.clone() }
}

/// The text of a value as `String(value)` and `localeCompare` see it.
fn show(value: &Value) -> String {
    js::string(value)
}

/// `Object.entries` of an object, or of an array (its indexes are its keys).
fn entries(value: &Value) -> Vec<(String, &Value)> {
    match value {
        Value::Object(fields) => fields.iter().map(|(key, field)| (key.clone(), field)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(index, item)| (index.to_string(), item)).collect(),
        _ => Vec::new(),
    }
}

/// Whether `typeof value === "object"` and it is not null.
fn is_object_like(value: &Value) -> bool {
    matches!(value, Value::Object(_) | Value::Array(_))
}

fn lines_of(text: &str) -> Vec<String> {
    text.replace("\r\n", "\n").split('\n').map(str::to_owned).collect()
}

fn unix_newlines(text: &str) -> String {
    text.replace("\r\n", "\n")
}

fn text_cmp(a: &Value, b: &Value) -> Ordering {
    locale_compare(&show(a), &show(b))
}

/// `Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)))`.
fn sorted_map(mut pairs: Vec<(String, Value)>) -> Map {
    pairs.sort_by(|a, b| locale_compare(&a.0, &b.0));
    pairs.into_iter().collect()
}

/// Which message of which chat and run is which, when ids differ between computers: a chat is
/// told by its title and messages, a run by its chat and status.
struct Signatures {
    bot_id: String,
    chats: HashMap<String, String>,
    runs: HashMap<String, String>,
}

impl Signatures {
    fn new(bot_id: &Value, chats: &[Value], runs: &[Value]) -> Self {
        let mut chat_sigs = HashMap::new();
        for chat in chats {
            let Some(id) = chat.filled("id") else { continue };
            let messages: Vec<Value> = chat
                .list("messages")
                .iter()
                .map(|msg| json!({ "role": or(msg.at("role"), json!("")), "text": or(msg.at("text"), json!("")), "time": or(msg.at("time"), json!(0)) }))
                .collect();
            let sig = canonical_json(&json!({ "title": or(chat.at("title"), json!("")), "main": truthy(chat.at("main")), "messages": messages }));
            chat_sigs.insert(id.to_owned(), sha256_hex(sig));
        }
        let mut run_sigs = HashMap::new();
        for run in runs {
            let Some(id) = run.filled("id") else { continue };
            let chat_ref = run.text("chatId").and_then(|chat| chat_sigs.get(chat)).map_or_else(|| or(run.at("chatId"), json!("")), |sig| json!(sig));
            let time = [run.at("time"), run.at("createdAt"), run.at("startedAt")].into_iter().find(|v| !v.is_null()).cloned().unwrap_or_else(|| json!(0));
            let sig = canonical_json(&json!({
                "chatRef": chat_ref,
                "status": or(run.at("status"), json!("")),
                "proactive": truthy(run.at("proactive")),
                "silent": truthy(run.at("silent")),
                "time": time,
            }));
            run_sigs.insert(id.to_owned(), sha256_hex(sig));
        }
        Self { bot_id: bot_id.as_str().unwrap_or("").to_owned(), chats: chat_sigs, runs: run_sigs }
    }

    fn is_self(&self, value: &Value) -> bool {
        !self.bot_id.is_empty() && value.as_str() == Some(self.bot_id.as_str())
    }

    /// A run id as the manifest names it: its signature, or itself when it has none. A missing or empty id is no reference.
    fn run_ref(&self, id: &Value) -> Option<Value> {
        let id = id.as_str().filter(|id| !id.is_empty())?;
        Some(self.runs.get(id).map_or_else(|| json!(id), |sig| json!(sig)))
    }
}

fn is_provenance_record(value: &Value) -> bool {
    value.is_object() && (value.at("source").is_object() || value.at("bots").is_array())
}

/// An entry of a continuity store with the ids that differ between computers replaced by what they stand for.
fn canon_entry(entry: &Value, sigs: &Signatures) -> Value {
    let Some(fields) = entry.as_object() else { return entry.clone() };
    let mut out = fields.clone();
    if let Some(bots) = fields.get("bots").and_then(Value::as_array) {
        let mut mapped: Vec<Value> = bots.iter().map(|bot| if sigs.is_self(bot) { json!("<self>") } else { bot.clone() }).collect();
        mapped.sort_by(text_cmp);
        out.put("bots", Value::Array(mapped));
    }
    if let Some(source) = fields.get("source").filter(|source| source.is_object()) {
        let mut src = source.as_object().cloned().unwrap_or_default();
        if sigs.is_self(source.at("botId")) {
            src.put("botId", "<self>");
        }
        if source.text("type") == Some("chat") {
            let chat_id = source.text("chatId").unwrap_or("").to_owned();
            let run_id = source.text("runId").unwrap_or("").to_owned();
            src.shift_remove("chatId");
            src.shift_remove("runId");
            if !truthy(source.at("unmoved")) && !chat_id.is_empty() && sigs.chats.contains_key(&chat_id) {
                src.put("chatRef", sigs.chats[&chat_id].as_str());
                src.shift_remove("unmoved");
                if !run_id.is_empty() && sigs.runs.contains_key(&run_id) {
                    src.put("runRef", sigs.runs[&run_id].as_str());
                }
            } else {
                src.put("unmoved", true);
            }
        } else {
            let mut unmoved = truthy(source.at("unmoved"));
            if let Some(chat_id) = source.text("chatId") {
                src.shift_remove("chatId");
                match sigs.chats.get(chat_id) {
                    Some(sig) if !unmoved => src.put("chatRef", sig.as_str()),
                    _ => unmoved = true,
                }
            }
            if let Some(run_id) = source.text("runId") {
                src.shift_remove("runId");
                match sigs.runs.get(run_id) {
                    Some(sig) if !unmoved => src.put("runRef", sig.as_str()),
                    _ => unmoved = true,
                }
            }
            if unmoved {
                src.shift_remove("chatRef");
                src.shift_remove("runRef");
                src.put("unmoved", true);
            }
        }
        out.put("source", Value::Object(src));
    }
    Value::Object(out)
}

/// A JSON Lines file with its provenance ids replaced; `sort_by_id` puts the lines in a fixed order.
fn canon_jsonl(text: &str, sigs: &Signatures, sort_by_id: bool) -> String {
    let mut parsed: Vec<(String, String)> = lines_of(text)
        .into_iter()
        .filter(|line| !js::trim(line).is_empty())
        .map(|line| {
            if let Ok(record) = serde_json::from_str::<Value>(&line)
                && is_provenance_record(&record)
            {
                return (record.text("id").unwrap_or("").to_owned(), canonical_json(&canon_entry(&record, sigs)));
            }
            (String::new(), js::trim(&line).to_owned())
        })
        .collect();
    if sort_by_id {
        parsed.sort_by(|a, b| if a.0 != b.0 { locale_compare(&a.0, &b.0) } else { locale_compare(&a.1, &b.1) });
    }
    parsed.into_iter().map(|(_, text)| text).collect::<Vec<_>>().join("\n")
}

/// The id or slug a person-or-group entry is found by.
pub fn named_entry_key(entry: &Value) -> String {
    if !entry.is_object() {
        return String::new();
    }
    entry.filled("slug").or_else(|| entry.filled("id")).unwrap_or("").to_owned()
}

fn saved_fork_entries(chat: &Value) -> Vec<(String, &Value)> {
    let Some(forks) = chat.at("savedForks").as_object() else { return Vec::new() };
    let mut out: Vec<(String, &Value)> =
        forks.iter().filter(|(_, fork)| fork.is_object() && fork.at("messages").is_array()).map(|(id, fork)| (id.clone(), fork)).collect();
    out.sort_by(|a, b| locale_compare(&a.0, &b.0));
    out
}

fn all_chat_messages(chat: &Value) -> Vec<&Value> {
    let mut out: Vec<&Value> = chat.list("messages").iter().collect();
    for (_, fork) in saved_fork_entries(chat) {
        out.extend(fork.list("messages"));
    }
    out
}

fn has_proactive_card_ref(msg: &Value) -> bool {
    truthy(msg.at("proactiveRunId")) || is_object_like(msg.at("alert"))
}

fn has_run_or_card_ref(msg: &Value) -> bool {
    truthy(msg.at("runId")) || has_proactive_card_ref(msg)
}

/// A message as the manifest sees it: what was said, and the runs and cards it refers to.
fn normalize_message(msg: &Value, sigs: &Signatures) -> Value {
    let mut out = Map::new();
    out.put("role", or(msg.at("role"), json!("")));
    out.put("text", or(msg.at("text"), json!("")));
    out.put("time", or(msg.at("time"), json!(0)));
    if let Some(run) = sigs.run_ref(msg.at("runId")) {
        out.put("runId", run);
    }
    if let Some(run) = sigs.run_ref(msg.at("proactiveRunId")) {
        out.put("proactiveRunId", run);
    }
    let alert = msg.at("alert");
    if is_object_like(alert) {
        let mut shown = Map::new();
        if let Some(run) = sigs.run_ref(alert.at("runId")) {
            shown.put("runId", run);
        }
        for key in ["offer", "chosen"] {
            if alert.has(key) {
                shown.put(key, alert.at(key).clone());
            }
        }
        out.put("alert", Value::Object(shown));
    }
    Value::Object(out)
}

/// The retained proactive traces, one JSON object per line, with ids that differ between computers replaced.
fn normalize_traces(raw: &Value, sigs: &Signatures) -> Vec<Value> {
    let Some(text) = raw.as_str().filter(|text| !js::trim(text).is_empty()) else { return Vec::new() };
    let mut out = Vec::new();
    for line in lines_of(text) {
        let trimmed = js::trim(&line);
        if trimmed.is_empty() {
            continue;
        }
        let entry = match serde_json::from_str::<Value>(trimmed) {
            Ok(entry) if truthy(&entry) && is_object_like(&entry) => entry,
            _ => {
                out.push(json!({ "raw": trimmed }));
                continue;
            }
        };
        let mut rest = Map::new();
        for (key, field) in entries(&entry) {
            if !matches!(key.as_str(), "bots" | "delivery" | "runId") || !entry.is_object() {
                rest.put(&key, field.clone());
            }
        }
        let bots: Vec<Value> = entry
            .at("bots")
            .as_array()
            .map_or_else(Vec::new, |bots| bots.iter().map(|id| if sigs.is_self(id) { json!("<self>") } else { id.clone() }).collect());
        rest.put("bots", Value::Array(bots));
        if let Some(run) = sigs.run_ref(entry.at("runId")) {
            rest.put("runId", run);
        }
        let delivery = entry.at("delivery");
        if is_object_like(delivery) {
            let mut shown = Map::new();
            let mut chat_id = &Value::Null;
            for (key, field) in entries(delivery) {
                if key == "chatId" && delivery.is_object() {
                    chat_id = field;
                } else {
                    shown.put(&key, field.clone());
                }
            }
            if truthy(chat_id) {
                match chat_id.as_str().and_then(|id| sigs.chats.get(id)) {
                    Some(sig) => shown.put("chatRef", sig.as_str()),
                    None => shown.put("chatId", chat_id.clone()),
                }
            }
            rest.put("delivery", Value::Object(shown));
        }
        out.push(Value::Object(rest));
    }
    out
}

fn skill_file_manifest(files: &[Value]) -> Value {
    let mut shown: Vec<Value> =
        files.iter().map(|file| json!({ "relPath": file.at("relPath").clone(), "sha256": sha256_of(file.at("contentBase64")) })).collect();
    shown.sort_by(|a, b| text_cmp(a.at("relPath"), b.at("relPath")));
    Value::Array(shown)
}

/// `{ key: value }` of the fields of `source` that exist (`undefined` is left out of a checksum, `null` is not).
fn picked(source: &Value, keys: &[&str]) -> Value {
    let mut out = Map::new();
    for key in keys {
        if source.has(key) {
            out.put(key, source.at(key).clone());
        }
    }
    Value::Object(out)
}

fn attachment_list(items: &[Value]) -> Vec<Value> {
    let mut shown: Vec<Value> = items
        .iter()
        .map(|att| json!({ "relPath": show(&or(att.at("relPath"), json!(""))), "sha256": show(&or(att.at("sha256"), json!(""))), "bytes": json::number(js::to_number(&or(att.at("bytes"), json!(0)))) }))
        .collect();
    shown.sort_by(|a, b| text_cmp(a.at("relPath"), b.at("relPath")));
    shown
}

fn normalize_goals(raw: &[Value]) -> Vec<Value> {
    let mut titles: HashMap<String, Value> = HashMap::new();
    for goal in raw {
        if let Some(id) = goal.at("item").text("id") {
            titles.insert(id.to_owned(), or(goal.at("item").at("title"), json!("")));
        }
    }
    let mut goals: Vec<Value> = raw
        .iter()
        .map(|goal| {
            let item = if goal.at("item").is_object() { goal.at("item") } else { &Value::Null };
            let text_files = goal.at("textFiles");
            let read_state = goal.at("letterReadState");
            let parent = item.at("parentGoalId");
            let mut routine_ids: Vec<Value> = item.list("linkedRoutineIds").to_vec();
            routine_ids.sort_by(|a, b| crate::text::units_compare(&show(a), &show(b)));
            let mut out = Map::new();
            out.put("title", or(item.at("title"), json!("")));
            out.put("body", or(item.at("body"), json!("")));
            out.put("status", or(item.at("status"), json!("open")));
            out.put("category", or(item.at("category"), json!("")));
            out.put("notToday", truthy(item.at("notToday")));
            out.put("isSubgoal", truthy(parent));
            let parent_title = if truthy(parent) { parent.as_str().and_then(|id| titles.get(id)).cloned().unwrap_or_else(|| json!("")) } else { json!("") };
            out.put("parentTitle", parent_title);
            out.put("linkedRoutineIds", Value::Array(if item.at("linkedRoutineIds").is_array() { routine_ids } else { Vec::new() }));
            out.put("progressCount", json::number(js::to_number(&or(item.at("progressCount"), json!(0)))));
            out.put("lastProgressAt", or(item.at("lastProgressAt"), Value::Null));
            let files: Vec<(String, Value)> = entries(text_files)
                .into_iter()
                .filter(|(rel, text)| text_files.is_object() && is_safe_goal_text_rel_path(rel) && text.is_string())
                .map(|(rel, text)| (rel, json!(sha256_hex(unix_newlines(text.as_str().unwrap_or(""))))))
                .collect();
            out.put("textFiles", Value::Object(sorted_map(files)));
            out.put("attachments", Value::Array(attachment_list(goal.list("attachments"))));
            if read_state.is_object() && !read_state.as_object().is_some_and(Map::is_empty) {
                let pairs: Vec<(String, Value)> = entries(read_state).into_iter().map(|(key, value)| (key, value.clone())).collect();
                out.put("letterReadState", Value::Object(sorted_map(pairs)));
            }
            Value::Object(out)
        })
        .collect();
    goals.sort_by(|a, b| {
        for key in ["title", "parentTitle", "body"] {
            let order = text_cmp(a.at(key), b.at(key));
            if order != Ordering::Equal {
                return order;
            }
        }
        locale_compare(&canonical_json(a), &canonical_json(b))
    });
    goals
}

struct Named {
    index: Vec<Value>,
    pages: Map,
}

fn normalize_named(slice: &Value, sigs: &Signatures) -> Named {
    let mut index: Vec<Value> = slice.list("index").iter().filter(|entry| !named_entry_key(entry).is_empty()).map(|entry| canon_entry(entry, sigs)).collect();
    index.sort_by(|a, b| {
        let (ka, kb) = (named_entry_key(a), named_entry_key(b));
        if ka != kb { locale_compare(&ka, &kb) } else { locale_compare(&canonical_json(a), &canonical_json(b)) }
    });
    let pages: Vec<(String, Value)> = entries(slice.at("pages"))
        .into_iter()
        .filter(|(_, text)| slice.at("pages").is_object() && text.is_string())
        .map(|(name, text)| {
            let text = text.as_str().unwrap_or("");
            let shown = if name.ends_with(".jsonl") { canon_jsonl(text, sigs, true) } else { unix_newlines(text) };
            (name, json!(shown))
        })
        .collect();
    Named { index, pages: sorted_map(pages) }
}

impl Named {
    fn shown(&self) -> Value {
        json!({ "index": self.index.clone(), "pages": self.pages.clone() })
    }
}

struct FrameShown(Value);

fn normalize_frames(frames: &Value) -> Vec<FrameShown> {
    let mut shown: Vec<FrameShown> = entries(frames)
        .into_iter()
        .map(|(_, frame)| frame)
        .filter(|frame| truthy(frame.at("sqlite")) || truthy(frame.at("liveVersion")) || frame.at("blobs").as_array().is_some_and(|blobs| !blobs.is_empty()))
        .map(|frame| {
            FrameShown(json!({
                "htmlSha256": frame.text("html").map_or_else(String::new, sha256_hex),
                "sqlite": truthy(frame.at("sqlite")),
                "liveVersion": frame.text("liveVersion").unwrap_or(""),
                "blobs": attachment_list(frame.list("blobs")),
            }))
        })
        .collect();
    shown.sort_by(|a, b| locale_compare(&canonical_json(&a.0), &canonical_json(&b.0)));
    shown
}

fn chat_order(a: &(bool, String, Value), b: &(bool, String, Value)) -> Ordering {
    if a.0 == b.0 {
        locale_compare(&a.1, &b.1)
    } else if a.0 {
        Ordering::Less
    } else {
        Ordering::Greater
    }
}

/// Computes the counts and the two SHA-256 digests of a bot bundle. The source computes it before it
/// sends and the target again from what it stored, so both must follow the same rules to the letter.
/// A part that is not the shape a bundle has counts as empty.
pub fn compute_bundle_manifest(bundle: &Value) -> Value {
    let chats = bundle.list("chats");
    let runs = bundle.list("runs");
    let panels = bundle.list("panels");
    let frames = if is_object_like(bundle.at("frames")) { bundle.at("frames") } else { &Value::Null };
    let profiles = if is_object_like(bundle.at("profileFiles")) { bundle.at("profileFiles") } else { &Value::Null };
    let skills = bundle.list("skills");
    let plugin_enablement = bundle.list("pluginEnablement");
    let project_refs = bundle.list("projectRefs");
    let memory = bundle.text("memory").unwrap_or("");
    let feed_taste = bundle.text("feedTaste").map(|text| js::trim(&unix_newlines(text)).to_owned()).unwrap_or_default();
    let bot = bundle.at("bot");
    let sigs = Signatures::new(bot.at("id"), chats, runs);
    let traces = normalize_traces(bundle.at("traces"), &sigs);
    let message_count: usize = chats.iter().map(|chat| chat.list("messages").len()).sum();
    let routine_count: usize = chats.iter().map(|chat| chat.list("schedules").len()).sum();
    let proactive_card_ref_count: usize = chats.iter().map(|chat| all_chat_messages(chat).into_iter().filter(|msg| has_proactive_card_ref(msg)).count()).sum();
    let is_v2 = js::to_number(&or(bundle.at("version"), json!(1))) >= 2.0 || bundle.has("continuity") || bundle.has("goals");

    let continuity = if bundle.at("continuity").is_object() { bundle.at("continuity") } else { &Value::Null };
    let continuity_files: Map = {
        let files = continuity.at("files");
        let pairs: Vec<(String, Value)> = entries(files)
            .into_iter()
            .filter(|(_, text)| files.is_object() && text.is_string())
            .map(|(path, text)| {
                let text = text.as_str().unwrap_or("");
                let shown = if path.ends_with(".jsonl") && !path.starts_with(".premigration/") { canon_jsonl(text, &sigs, false) } else { unix_newlines(text) };
                (path, json!(shown))
            })
            .collect();
        sorted_map(pairs)
    };
    let owner = continuity.at("owner");
    let mut bank: Vec<Value> = owner.list("bank").iter().filter(|entry| entry.at("id").is_string()).map(|entry| canon_entry(entry, &sigs)).collect();
    bank.sort_by(|a, b| text_cmp(a.at("id"), b.at("id")));
    let people = normalize_named(owner.at("people"), &sigs);
    let groups = normalize_named(owner.at("groups"), &sigs);

    let goals = normalize_goals(bundle.list("goals"));
    let goal_attachment_count: usize = goals.iter().map(|goal| goal.list("attachments").len()).sum();
    let frame_shown = normalize_frames(frames);
    let frame_blob_count: usize = frame_shown.iter().map(|frame| frame.0.list("blobs").len()).sum();
    let has_continuity_content = !continuity_files.is_empty()
        || !bank.is_empty()
        || !people.index.is_empty()
        || !people.pages.is_empty()
        || !groups.index.is_empty()
        || !groups.pages.is_empty()
        || !goals.is_empty()
        || goal_attachment_count > 0
        || frame_blob_count > 0;
    let requires_extended_receipt = !traces.is_empty() || proactive_card_ref_count > 0 || has_continuity_content;

    let profile_files: Vec<(String, Value)> =
        entries(profiles).into_iter().filter(|(_, text)| text.as_str().is_some_and(|text| !text.is_empty())).map(|(name, text)| (name, text.clone())).collect();
    let profile_files = sorted_map(profile_files);
    let memory_shown = js::trim(&unix_newlines(memory)).to_owned();

    let mut shown_panels: Vec<Value> = panels
        .iter()
        .map(|panel| json!({ "key": or(panel.at("key"), json!("")), "title": or(panel.at("title"), json!("")), "blocks": or(panel.at("blocks"), json!([])) }))
        .collect();
    shown_panels.sort_by(|a, b| text_cmp(a.at("key"), b.at("key")));
    let mut shown_skills: Vec<Value> = skills
        .iter()
        .map(|skill| {
            let mut out = Map::new();
            if skill.has("name") {
                out.put("name", skill.at("name").clone());
            }
            out.put("files", skill_file_manifest(skill.list("files")));
            Value::Object(out)
        })
        .collect();
    shown_skills.sort_by(|a, b| text_cmp(a.at("name"), b.at("name")));
    let mut shown_plugins: Vec<Value> = plugin_enablement.iter().map(|item| picked(item, &["id", "name", "scope"])).collect();
    shown_plugins.sort_by(|a, b| text_cmp(a.at("id"), b.at("id")));
    let mut shown_refs: Vec<Value> = project_refs
        .iter()
        .map(|item| {
            let mut out = picked(item, &["id", "name"]);
            out.put("folder", or(item.at("folder"), json!("")));
            out
        })
        .collect();
    shown_refs.sort_by(|a, b| text_cmp(a.at("id"), b.at("id")));

    let mut base = Map::new();
    base.put(
        "bot",
        json!({
            "name": or(bot.at("name"), json!("")),
            "role": or(bot.at("role"), json!("")),
            "instructions": or(bot.at("instructions"), json!("")),
            "summary": or(bot.at("summary"), json!("")),
            "skillsOff": or(bot.at("skillsOff"), json!([])),
            "mcpOff": or(bot.at("mcpOff"), json!([])),
        }),
    );
    base.put("profileFiles", Value::Object(profile_files.clone()));
    base.put("memory", memory_shown.as_str());
    if !feed_taste.is_empty() {
        base.put("feedTaste", feed_taste.as_str());
    }
    base.put("panels", Value::Array(shown_panels));
    base.put("skills", Value::Array(shown_skills));
    base.put("pluginEnablement", Value::Array(shown_plugins));
    base.put("projectRefs", Value::Array(shown_refs));

    let schedules = |chat: &Value| -> Value {
        Value::Array(
            chat.list("schedules")
                .iter()
                .map(|sched| {
                    json!({
                        "name": or(sched.at("name"), json!("")),
                        "prompt": or(sched.at("prompt"), json!("")),
                        "cron": or(sched.at("cron"), json!("")),
                        "timezone": or(sched.at("timezone"), json!("")),
                        "recurring": truthy(sched.at("recurring")),
                        "routine": truthy(sched.at("routine")),
                    })
                })
                .collect(),
        )
    };

    // The digest of an older host: it counts what was said and the routines, nothing more.
    let mut v1_chats: Vec<(bool, String, Value)> = chats
        .iter()
        .map(|chat| {
            let messages: Vec<Value> = chat
                .list("messages")
                .iter()
                .map(|msg| json!({ "role": or(msg.at("role"), json!("")), "text": or(msg.at("text"), json!("")), "time": or(msg.at("time"), json!(0)) }))
                .collect();
            let title = or(chat.at("title"), json!(""));
            let shown = json!({ "title": title.clone(), "main": truthy(chat.at("main")), "messages": messages, "schedules": schedules(chat) });
            (truthy(chat.at("main")), show(&title), shown)
        })
        .collect();
    v1_chats.sort_by(chat_order);
    let mut v1 = base.clone();
    v1.put("chats", Value::Array(v1_chats.into_iter().map(|(_, _, chat)| chat).collect()));

    // The digest that adds runs and cards (also in saved forks), proactive traces and bundle v2 data.
    let mut v2 = base.clone();
    if !traces.is_empty() {
        v2.put("traces", Value::Array(traces.clone()));
    }
    if is_v2 {
        v2.put(
            "continuity",
            json!({ "files": continuity_files.clone(), "owner": { "bank": bank.clone(), "people": people.shown(), "groups": groups.shown() } }),
        );
        v2.put("goals", Value::Array(goals.clone()));
        if !frame_shown.is_empty() {
            v2.put("frameBlobs", Value::Array(frame_shown.iter().map(|frame| frame.0.clone()).collect()));
        }
    }
    let mut v2_chats: Vec<(bool, String, Value)> = chats
        .iter()
        .map(|chat| {
            let mut fork_refs = Vec::new();
            for (fork_id, fork) in saved_fork_entries(chat) {
                let refs: Vec<Value> = fork
                    .list("messages")
                    .iter()
                    .enumerate()
                    .filter(|(_, msg)| has_run_or_card_ref(msg))
                    .map(|(index, msg)| {
                        let mut out = Map::new();
                        out.put("index", index as i64);
                        if let Value::Object(shown) = normalize_message(msg, &sigs) {
                            out.extend(shown);
                        }
                        Value::Object(out)
                    })
                    .collect();
                if !refs.is_empty() {
                    fork_refs.push(json!({ "forkId": fork_id, "refs": refs }));
                }
            }
            let title = or(chat.at("title"), json!(""));
            let mut out = Map::new();
            out.put("title", title.clone());
            out.put("main", truthy(chat.at("main")));
            out.put("messages", Value::Array(chat.list("messages").iter().map(|msg| normalize_message(msg, &sigs)).collect()));
            if !fork_refs.is_empty() {
                out.put("savedForkRefs", Value::Array(fork_refs));
            }
            out.put("schedules", schedules(chat));
            (truthy(chat.at("main")), show(&title), Value::Object(out))
        })
        .collect();
    v2_chats.sort_by(chat_order);
    v2.put("chats", Value::Array(v2_chats.into_iter().map(|(_, _, chat)| chat).collect()));

    let mut out = Map::new();
    out.put("receiptVersion", MIGRATION_RECEIPT_VERSION);
    out.put("botId", or(bot.at("id"), json!("")));
    out.put("botName", or(bot.at("name"), json!("")));
    out.put("chatCount", chats.len());
    out.put("messageCount", message_count);
    out.put("routineCount", routine_count);
    out.put("panelCount", panels.len());
    out.put("frameCount", entries(frames).len());
    out.put("profileFileCount", profile_files.len());
    out.put("skillCount", skills.len());
    out.put("pluginCount", plugin_enablement.len());
    out.put("projectRefCount", project_refs.len());
    out.put("memoryBytes", memory_shown.len());
    out.put("traceCount", traces.len());
    out.put("proactiveCardRefCount", proactive_card_ref_count);
    out.put("requiresExtendedReceipt", requires_extended_receipt);
    if is_v2 {
        out.put("schemaVersion", CONVERT_SCHEMA_VERSION);
        out.put("continuityFileCount", continuity_files.len());
        out.put("bankEntryCount", bank.len());
        out.put("peopleIndexCount", people.index.len());
        out.put("peoplePageCount", people.pages.len());
        out.put("groupsIndexCount", groups.index.len());
        out.put("groupsPageCount", groups.pages.len());
        out.put("goalCount", goals.len());
        out.put("goalAttachmentCount", goal_attachment_count);
        if frame_blob_count > 0 {
            out.put("frameBlobCount", frame_blob_count);
        }
    }
    out.put("contentSha256", sha256_hex(canonical_json(&Value::Object(v1))));
    out.put("extendedSha256", sha256_hex(canonical_json(&Value::Object(v2))));
    Value::Object(out)
}

/// The outcome of comparing what a source expected with what a target stored.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub ok: bool,
    /// The target cannot verify what this bot carries; an update of the target is the way on.
    pub incompatible: bool,
    pub reason: Option<String>,
}

impl Receipt {
    fn passed() -> Self {
        Self { ok: true, incompatible: false, reason: None }
    }

    fn mismatch(reason: String) -> Self {
        Self { ok: false, incompatible: false, reason: Some(reason) }
    }

    fn incompatible(reason: &str) -> Self {
        Self { ok: false, incompatible: true, reason: Some(reason.into()) }
    }

    /// The receipt as the JavaScript returns it: `{ ok: true }` or `{ ok, incompatible?, reason }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.put("ok", self.ok);
        if self.incompatible {
            out.put("incompatible", true);
        }
        if let Some(reason) = &self.reason {
            out.put("reason", reason.as_str());
        }
        Value::Object(out)
    }
}

/// `a === b` for the two sides of a receipt, where a field that is not there differs from `null`.
fn same(expected: &Value, actual: &Value, key: &str) -> bool {
    match (expected.has(key), actual.has(key)) {
        (false, false) => true,
        (true, true) => match (expected.at(key), actual.at(key)) {
            (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
            (a, b) => a == b,
        },
        _ => false,
    }
}

fn shown(value: &Value, key: &str) -> String {
    if value.has(key) { show(value.at(key)) } else { "undefined".into() }
}

fn count(value: &Value, key: &str) -> f64 {
    if value.at(key).is_null() { 0.0 } else { js::to_number(value.at(key)) }
}

/// Compares what the source expected with what the target stored, field by field in a fixed order.
pub fn verify_transfer_receipt(expected: &Value, actual: &Value) -> Receipt {
    if !is_object_like(expected) || !is_object_like(actual) {
        return Receipt::mismatch("Missing transfer verification receipt.".into());
    }
    let mismatch = |field: &str| {
        Receipt::mismatch(format!("Verification mismatch on {field}: expected {}, target reported {}.", shown(expected, field), shown(actual, field)))
    };
    for field in [
        "chatCount",
        "messageCount",
        "routineCount",
        "panelCount",
        "profileFileCount",
        "skillCount",
        "pluginCount",
        "projectRefCount",
        "memoryBytes",
        "contentSha256",
    ] {
        if !same(expected, actual, field) {
            return mismatch(field);
        }
    }
    let has_continuity_content = [
        "continuityFileCount",
        "bankEntryCount",
        "peopleIndexCount",
        "peoplePageCount",
        "groupsIndexCount",
        "groupsPageCount",
        "goalCount",
        "goalAttachmentCount",
        "frameBlobCount",
    ]
    .iter()
    .any(|field| count(expected, field) > 0.0);
    let needs_extended = truthy(expected.at("requiresExtendedReceipt"))
        || count(expected, "traceCount") > 0.0
        || count(expected, "proactiveCardRefCount") > 0.0
        || has_continuity_content;
    let has_expected_extended = expected.filled("extendedSha256").is_some();
    let has_actual_extended = actual.filled("extendedSha256").is_some();
    if needs_extended && (!has_expected_extended || !has_actual_extended) {
        return Receipt::incompatible(
            "Destination host does not support verifying proactive traces, alert cards, or continuity data. Update Botkins on the destination host before moving this bot.",
        );
    }
    for field in [
        "continuityFileCount",
        "bankEntryCount",
        "peopleIndexCount",
        "peoplePageCount",
        "groupsIndexCount",
        "groupsPageCount",
        "goalCount",
        "goalAttachmentCount",
        "frameBlobCount",
    ] {
        if !expected.has(field) {
            continue;
        }
        if !actual.has(field) && has_continuity_content {
            return Receipt::incompatible(
                "Destination host does not support verifying continuity stores or goals. Update Botkins on the destination host before moving this bot.",
            );
        }
        if !same(expected, actual, field) {
            return mismatch(field);
        }
    }
    if has_expected_extended && has_actual_extended {
        for field in ["traceCount", "proactiveCardRefCount", "extendedSha256"] {
            if !same(expected, actual, field) {
                return mismatch(field);
            }
        }
    }
    Receipt::passed()
}

fn keys_len(value: &Value) -> usize {
    entries(value).len()
}

/// Whether the continuity or goals of a bundle hold anything: memory files, owner records, goals.
pub fn continuity_has_data(continuity: &Value, goals: &Value) -> bool {
    let owner = continuity.at("owner");
    keys_len(continuity.at("files")) > 0
        || !owner.list("bank").is_empty()
        || !owner.at("people").list("index").is_empty()
        || keys_len(owner.at("people").at("pages")) > 0
        || !owner.at("groups").list("index").is_empty()
        || keys_len(owner.at("groups").at("pages")) > 0
        || goals.as_array().is_some_and(|goals| !goals.is_empty())
}

/// Whether a bundle carries anything a host without `continuity-v1` cannot take.
pub fn bundle_has_continuity_data(bundle: &Value) -> bool {
    if !is_object_like(bundle) {
        return false;
    }
    if continuity_has_data(bundle.at("continuity"), bundle.at("goals")) {
        return true;
    }
    entries(bundle.at("frames"))
        .into_iter()
        .any(|(_, frame)| truthy(frame.at("sqlite")) || truthy(frame.at("liveVersion")) || frame.at("blobs").as_array().is_some_and(|blobs| !blobs.is_empty()))
}

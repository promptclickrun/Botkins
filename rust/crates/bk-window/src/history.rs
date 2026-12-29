//! The transcript belongs to the workspace. The shell only holds the visible end of one.
use crate::Windows;
use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_engine::TurnEngine;
use bk_state::{Chat, Doc, Run};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

pub(crate) const TAIL: usize = bk_linksync::summaries::CHAT_PAGE;

/// A page ends at the exclusive absolute cursor, even after a simultaneous append.
pub(crate) fn page(chat: &Chat, end: usize, limit: usize) -> Vec<Value> {
    let end = end.min(chat.messages.len());
    chat.messages.range(end.saturating_sub(limit), end).map(|row| Value::Object(row.to_map())).collect()
}

/// The desktop also needs the original usage breakdown and grouping keys. Keep steps and
/// reasoning on disk until that run is opened, including when the list itself is rebuilt.
pub(crate) fn summary(run: &Run) -> Value {
    let mut row = run.to_map();
    for &name in bk_engine::PRIVATE_RUN_FIELDS {
        row.shift_remove(name);
    }
    for name in ["recovery", "reasoning", "toolSchema", "instructions", "prompt", "input", "output", "raw", bk_core::BACKGROUND_JOBS] {
        row.shift_remove(name);
    }
    if !run.steps.is_empty() || run.extra.has("reasoning") {
        row.put("windowDetail", true);
        row.put("stepCount", run.steps.len());
    }
    bk_talk::activity::visible_activity_value(&Value::Object(row))
}

#[test]
fn cached_summary_keeps_delegated_commands_in_the_worker_view() {
    let mut run = Run::default();
    run.extra.put("teamwork", json!([{"id":"job","delegated":true,"reply":"private reply","status":"answered"}]));
    run.extra.put(bk_core::BACKGROUND_JOBS, json!([{"agentId":"job","command":"private command"}]));
    for &name in bk_engine::PRIVATE_RUN_FIELDS {
        run.extra.put(name, "private marker");
    }
    let shown = summary(&run);
    assert_eq!(shown.list("teamwork")[0].at("status"), "answered");
    assert!(!shown.to_string().contains("private"));
}

fn gone() -> Error {
    Error::new("This chat is no longer available.")
}

// A detail panel asks for the turn it displays, or the cards of the chosen project.
// Keep absolute positions even if the view skips every other row in this page.
fn selection(chat: &Chat, options: &Value, kind: &str) -> Result<Value> {
    let end = options.at("before").as_u64().ok_or_else(gone)?.min(chat.messages.len() as u64) as usize;
    let from = end.saturating_sub(256);
    let run = options.filled("run");
    let rows = chat.messages.read_window(from, end);
    if rows.len() != end - from {
        return Err(gone());
    }
    let mut matches = Vec::new();
    for (offset, row) in rows.iter().enumerate().rev() {
        let spoken = !row.words().trim().is_empty();
        let keep = match kind {
            "cards" => row.extra.truthy("projectCard"),
            "recent" => spoken,
            "reply" | "updates" => {
                run.is_some()
                    && row.run_id.as_deref() == run
                    && spoken
                    && if kind == "reply" { row.role == "assistant" && row.interim != Some(true) } else { row.interim == Some(true) }
            }
            _ => return Err(gone()),
        };
        if keep {
            let mut item = json!({"at":from+offset,"role":row.role,"time":row.time});
            if kind == "cards" {
                item.put("projectCard", row.extra.at("projectCard").clone());
            } else {
                item.put("text", row.words());
                item.set("botId", row.bot_id.clone());
                if kind == "updates" {
                    for name in ["voiceId", "voiceCaption", "voicePartial"] {
                        if let Some(value) = row.extra.get(name) {
                            item.put(name, value.clone());
                        }
                    }
                    item.put("interim", true);
                }
            }
            matches.push(item);
            if kind == "reply" || (kind == "recent" && matches.len() == 4) {
                break;
            }
        }
    }
    matches.reverse();
    Ok(json!({"from":from,"messages":matches}))
}

/// Search at most one page per call. Chats searches all spoken text, while the
/// command palette folds accents and takes the newest hit of the last 200 rows.
fn search(chat: &Chat, options: &Value, query: &str) -> Result<Value> {
    let total = chat.messages.len();
    let palette = options.yes("palette");
    let end = options.at("before").as_u64().map_or(total, |n| n as usize).min(total);
    let from = end.saturating_sub(if palette { 200 } else { 256 });
    let normalize = |text: &str| {
        let lower = text.to_lowercase();
        if palette { lower.nfkd().filter(|ch| !is_combining_mark(*ch)).collect() } else { lower }
    };
    let needle = normalize(query.trim());
    if needle.is_empty() {
        return Ok(json!({"from":0}));
    }
    let rows = chat.messages.read_window(from, end);
    if rows.len() != end - from {
        return Err(gone());
    }
    for (offset, row) in rows.iter().enumerate().rev() {
        let spoken = matches!(row.role.as_str(), "user" | "assistant");
        if row.role == "command" || (!palette && !spoken) {
            continue;
        }
        if let Some(text) = row.text.as_deref()
            && normalize(text).contains(&needle)
        {
            return Ok(json!({"from":from,"index":from+offset,"text":if palette {text} else {""}}));
        }
    }
    Ok(json!({"from":from}))
}

impl Windows {
    /// A page is a new read, not a grant inherited from an old snapshot. A permission
    /// prompt for another person's chat does not give access to their history.
    pub(crate) fn local_page(&self, id: &str, at: usize, options: &Value) -> Result<Value> {
        // A page can be anywhere in a long chat, on disk, and everyone waits while the state is held: only what the page is made
        // of is taken with it.
        let (chat, kept, runs) = {
            let state = self.ws.read();
            let chat = state.chat(id).ok_or_else(gone)?;
            if options.has("fork") && options.text("fork").unwrap_or_default() != chat.extra.text("activeFork").unwrap_or_default() {
                return Err(gone());
            }
            let asked = options.list("runs").iter().filter_map(Value::as_str).take(TAIL);
            let runs: Vec<Run> = asked.filter_map(|key| state.run(key)).filter(|run| run.chat_id == id).cloned().collect();
            (TurnEngine::chat_taken(chat), self.parts.engine.kept_model(&state, chat), runs)
        };
        let chat = &chat;
        let core = Value::Object(TurnEngine::chat_shown_with(&self.ws, chat, kept));
        let result = if let Some(query) = options.text("search") {
            search(chat, options, query)?
        } else if let Some(kind) = options.text("select") {
            selection(chat, options, kind)?
        } else if options.has("runs") {
            let shown = runs.iter().filter(|run| bk_engine::is_shown(&self.ws, run));
            json!({"runs": shown.map(|run| self.parts.engine.run_shown(&self.ws, run)).collect::<Vec<_>>()})
        } else {
            let total = chat.messages.len();
            let end = options.at("before").as_u64().map(|n| n as usize).unwrap_or_else(|| at.saturating_add(11)).min(total);
            let projection = options.text("projection");
            let limit = if projection.is_some() {
                256
            } else if options.has("before") {
                120
            } else {
                TAIL
            };
            let from = end.saturating_sub(limit);
            let rows = chat.messages.read_window(from, end);
            if rows.len() != end - from {
                return Err(gone());
            }
            let messages: Vec<_> = rows
                .iter()
                .map(|row| {
                    if matches!(projection, Some("rail" | "find")) {
                        let text = row.text.as_deref().unwrap_or_default();
                        let mut brief = json!({"role":row.role,"time":row.time,"runId":row.run_id,
                        "interim":row.interim,"text":if projection == Some("rail") { text.chars().take(256).collect::<String>() } else { text.to_owned() }});
                        for key in ["from", "handoffFrom", "voiceId", "voiceCaption", "fromWorkflow", "alert"] {
                            if let Some(value) = row.extra.get(key) {
                                brief.put(key, value.clone());
                            }
                        }
                        for key in ["answer", "request", "receipt"] {
                            if row.extra.truthy(key) {
                                brief.put(key, true);
                            }
                        }
                        if let Some(title) = row.extra.at("actionCard").text("title") {
                            brief.put("actionCard", json!({"title":title}));
                        }
                        if let Some(files) = &row.attachments {
                            brief.put("attachments", files.iter().map(|file| json!({"name":file.text("name")})).collect::<Vec<_>>());
                        }
                        return brief;
                    }
                    Value::Object(row.to_map())
                })
                .collect();
            json!({"from":from, "total":total, "messages":messages})
        };
        if self.parts.around.has_admin_mode() && !self.admin_mode() {
            let cut = self.parts.around.cut(&json!({"chats":[core], "runs":[], "live":{"requests":[]}}))?;
            if !cut.list("chats").iter().any(|row| row.text("id") == Some(id)) {
                return Err(gone());
            }
        }
        Ok(result)
    }
}

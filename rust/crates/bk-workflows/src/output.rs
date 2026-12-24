//! Output steps: a message or card in a chat, a post on Today, a notification, a GitHub action, or a change to a task.
//!
//! Follows `executeOutputNode`, `executeTaskOutput`, `resolveOutputCard`, `resolveCardBlock` and `resolveOutputA2ui` of
//! desktop/desktop/workflows.mjs, and the surface helpers of desktop/desktop/a2ui-host.mjs they use.

use std::sync::Arc;

use bk_a2ui::{
    summary::summarize_a2ui_surface,
    surface::{ApplyMeta, ApplyOptions, apply_a2ui_messages},
};
use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::Event;
use bk_state::{Chat, Message};
use bk_team::task_roles::{Actor, normalize_actor};

use crate::{
    collab::{GithubOutput, advance_lineage, check_workflow_output_task_cycle, external_by_ref},
    engine::Workflows,
    exec::{Done, Outcome, Stepped, model_asker},
    fields::{OUTPUT_DESTINATIONS, WORKFLOW_TASK_ACTIONS, frame_external_prompt, parse_needs_you, resolve},
    graph::sanitize_workflow,
};

const GOAL_CATEGORIES: [&str; 7] = ["health", "relationships", "finance", "career", "interests", "productivity", "other"];
const CARD_BADGE_TONES: [&str; 5] = ["neutral", "positive", "warning", "negative", "accent"];
/// The marker of a message that people don't see.
const SILENT: &str = bk_team::silent_reply::SILENT;

fn failure(message: impl Into<String>) -> crate::collab::Failure {
    crate::collab::Failure { message: message.into(), code: None, uncertain: None }
}

fn tone(value: &Value) -> Option<&str> {
    value.as_str().filter(|tone| CARD_BADGE_TONES.contains(tone))
}

fn safe_external_url(raw: &Value) -> String {
    let Some(text) = raw.as_str() else { return String::new() };
    let url = js::trim(text);
    let lower = url.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") { url.to_owned() } else { String::new() }
}

/// `String(r(value))`: a text with its fields resolved, any other value as text.
fn shown(value: &Value, context: &Value) -> String {
    match value {
        Value::String(text) => resolve(text, context),
        other => js::string(other),
    }
}

/// `String(r(block.x ?? ""))`.
fn shown_or_empty(value: &Value, context: &Value) -> String {
    if value.is_null() { String::new() } else { shown(value, context) }
}

fn trimmed(text: String) -> String {
    js::trim(&text).to_owned()
}

fn resolve_card_block(block: &Value, context: &Value) -> Option<Value> {
    let kind = block.at("type").as_str().filter(|_| block.is_object())?;
    let note = |block: &Value| if block.has("note") { trimmed(shown(block.at("note"), context)) } else { String::new() };
    match kind {
        "markdown" => {
            let text = trimmed(shown_or_empty(block.at("text"), context));
            (!text.is_empty()).then(|| json!({"type": "markdown", "text": text}))
        }
        "metric" => {
            let label = trimmed(shown_or_empty(block.at("label"), context));
            let value = trimmed(shown_or_empty(block.at("value"), context));
            let note = note(block);
            if label.is_empty() && value.is_empty() {
                return None;
            }
            let mut out = json!({"type": "metric", "label": label, "value": value});
            if !note.is_empty() {
                out.put("note", note);
            }
            Some(out)
        }
        "list" => {
            let items: Vec<Value> =
                block.list("items").iter().map(|item| trimmed(shown(item, context))).filter(|item| !item.is_empty()).map(Value::String).collect();
            (!items.is_empty()).then(|| json!({"type": "list", "items": items}))
        }
        "table" => {
            let columns: Vec<Value> = block.list("columns").iter().map(|column| Value::String(trimmed(shown(column, context)))).collect();
            let rows: Vec<Value> = block
                .list("rows")
                .iter()
                .filter(|row| row.is_array())
                .map(|row| Value::Array(row.list("").iter().map(|cell| Value::String(trimmed(shown(cell, context)))).collect()))
                .collect();
            (!columns.is_empty() && !rows.is_empty()).then(|| json!({"type": "table", "columns": columns, "rows": rows}))
        }
        "badges" => {
            let items: Vec<Value> = block
                .list("items")
                .iter()
                .filter(|item| item.is_object())
                .filter_map(|item| {
                    let label = trimmed(shown_or_empty(item.at("label"), context));
                    if label.is_empty() {
                        return None;
                    }
                    let mut badge = json!({"label": label});
                    if let Some(tone) = tone(item.at("tone")) {
                        badge.put("tone", tone);
                    }
                    Some(badge)
                })
                .collect();
            (!items.is_empty()).then(|| json!({"type": "badges", "items": items}))
        }
        "progress" => {
            let label = trimmed(shown_or_empty(block.at("label"), context));
            let note = note(block);
            if label.is_empty() {
                return None;
            }
            let number = |value: &Value, fallback: f64| if value.is_null() { fallback } else { js::to_number(value) };
            let mut out = json!({"type": "progress", "label": label, "value": bk_base::json::number(number(block.at("value"), 0.0)), "max": bk_base::json::number(number(block.at("max"), 100.0))});
            if !note.is_empty() {
                out.put("note", note);
            }
            Some(out)
        }
        _ => None,
    }
}

/// A resolved card and the text that stands for it.
struct Card {
    action_card: Value,
    fallback_text: String,
}

fn resolve_output_card(card: &Value, context: &Value, fallback_title: &str, fallback_text: &str, bots: &[(String, String)]) -> Card {
    let text_of = |value: &Value| if bk_base::json::truthy(value) { js::string(value) } else { String::new() };
    let title = {
        let resolved = trimmed(resolve(&text_of(card.at("title")), context));
        if resolved.is_empty() { fallback_title.to_owned() } else { resolved }
    };
    let subtitle = card.at("subtitle").as_str().map(|text| trimmed(resolve(text, context))).unwrap_or_default();
    let raw_needs = match card.at("needsYou") {
        Value::String(text) => Value::String(resolve(text, context)),
        other => other.clone(),
    };
    let needs_you = parse_needs_you(&raw_needs);
    let body = card.at("body").as_str().map(|text| trimmed(resolve(text, context))).unwrap_or_default();
    let fields: Vec<(String, String, Option<String>)> = card
        .at("fields")
        .as_array()
        .map(|fields| {
            fields
                .iter()
                .filter(|field| field.is_object())
                .filter_map(|field| {
                    let label = trimmed(resolve(&shown_or_empty(field.at("label"), &Value::Null), context));
                    let value = trimmed(resolve(&shown_or_empty(field.at("value"), &Value::Null), context));
                    (!value.is_empty()).then(|| (label, value, tone(field.at("tone")).map(str::to_owned)))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut blocks: Vec<Value> = Vec::new();
    if card.at("blocks").as_array().is_some_and(|blocks| !blocks.is_empty()) {
        blocks = card.list("blocks").iter().filter_map(|block| resolve_card_block(block, context)).collect();
    } else {
        if !fields.is_empty() {
            let items: Vec<Value> = fields
                .iter()
                .map(|(label, value, tone)| {
                    let mut badge = json!({"label": if label.is_empty() { value.clone() } else { format!("{label}: {value}") }});
                    if let Some(tone) = tone {
                        badge.put("tone", tone.as_str());
                    }
                    badge
                })
                .collect();
            blocks.push(json!({"type": "badges", "items": items}));
        }
        let markdown = if body.is_empty() { fallback_text } else { &body };
        if !markdown.is_empty() {
            blocks.push(json!({"type": "markdown", "text": markdown}));
        }
    }
    let mut link: Option<(String, String)> = None;
    if card.at("link").is_object() {
        let url = safe_external_url(&Value::String(resolve(&shown_or_empty(card.at("link").at("url"), &Value::Null), context)));
        if !url.is_empty() {
            let label = trimmed(resolve(&shown_or_empty(card.at("link").at("label"), &Value::Null), context));
            link = Some((if label.is_empty() { "View on GitHub".to_owned() } else { label }, url));
        }
    }
    let mut dispatch: Option<Value> = None;
    let spec = card.at("dispatch");
    if spec.is_object() {
        let prompt = trimmed(resolve(&shown_or_empty(spec.at("prompt"), &Value::Null), context));
        if !prompt.is_empty() {
            let bot_id = spec.at("botId").as_str().map(|id| js::trim(id).to_owned()).unwrap_or_default();
            let bot_name = spec.at("botName").as_str().map(|name| trimmed(resolve(name, context))).unwrap_or_default();
            let matched = (!bot_id.is_empty())
                .then(|| bots.iter().find(|(id, _)| *id == bot_id))
                .flatten()
                .or_else(|| (!bot_name.is_empty()).then(|| bots.iter().find(|(_, name)| name.to_lowercase() == bot_name.to_lowercase())).flatten());
            let chat_title = spec.at("chatTitle").as_str().map(|text| trimmed(resolve(text, context))).unwrap_or_default();
            let label = spec.at("label").as_str().map(|text| trimmed(resolve(text, context))).unwrap_or_default();
            let mut out = Map::new();
            if let Some((id, name)) = matched {
                out.put("botId", id.as_str());
                out.put("botName", name.as_str());
            } else {
                if !bot_id.is_empty() {
                    out.put("botId", bot_id);
                }
                if !bot_name.is_empty() {
                    out.put("botName", bot_name);
                }
            }
            if !label.is_empty() {
                out.put("label", label);
            }
            if !chat_title.is_empty() {
                out.put("chatTitle", chat_title);
            }
            out.put("prompt", prompt);
            dispatch = Some(Value::Object(out));
        }
    }
    let mut action = Map::new();
    action.put("id", format!("card_{}", js::head(&bk_base::uuid(), 10)));
    action.put("title", title.clone());
    if !subtitle.is_empty() {
        action.put("subtitle", subtitle.clone());
    }
    action.put("blocks", Value::Array(blocks.clone()));
    if let Some((label, url)) = &link {
        action.put("link", json!({"label": label, "url": url}));
    }
    action.put("needsYou", needs_you);
    if let Some(dispatch) = dispatch {
        action.put("dispatch", dispatch);
    }
    action.put("state", "open");
    let mut parts = vec![format!("**{title}** — {}", if needs_you { "Needs your direction" } else { "No input needed" })];
    if !subtitle.is_empty() {
        parts.push(subtitle);
    }
    if !fields.is_empty() {
        parts.push(
            fields.iter().map(|(label, value, _)| if label.is_empty() { value.clone() } else { format!("{label}: {value}") }).collect::<Vec<_>>().join(" · "),
        );
    }
    if !body.is_empty() {
        parts.push(body);
    } else if fallback_text.is_empty() {
        for block in &blocks {
            match block.text("type") {
                Some("markdown") if bk_base::json::truthy(block.at("text")) => parts.push(js::string(block.at("text"))),
                Some("list") if !block.list("items").is_empty() => {
                    parts.push(block.list("items").iter().map(|item| format!("- {}", js::string(item))).collect::<Vec<_>>().join("\n"))
                }
                _ => {}
            }
        }
    }
    if let Some((label, url)) = &link {
        parts.push(format!("[{label}]({url})"));
    }
    Card { action_card: Value::Object(action), fallback_text: parts.join("\n\n") }
}

fn resolve_deep(value: &Value, context: &Value, depth: usize) -> Value {
    if depth > 16 {
        return value.clone();
    }
    match value {
        Value::String(text) => Value::String(resolve(text, context)),
        Value::Array(items) => Value::Array(items.iter().map(|item| resolve_deep(item, context, depth + 1)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), resolve_deep(item, context, depth + 1))).collect()),
        other => other.clone(),
    }
}

/// Where a surface is held.
enum Holder {
    Message(usize),
    Run(String),
}

/// What an output step's A2UI made.
struct Built {
    surfaces: Vec<Value>,
    updated: Vec<String>,
    deleted: Vec<String>,
    fallback_text: String,
}

fn parse_messages(text: &str) -> Result<Vec<Value>, bk_base::Error> {
    let parsed: Value = serde_json::from_str(text).map_err(|error| bk_base::Error::new(error.to_string()))?;
    Ok(match parsed {
        Value::Array(items) => items,
        other => vec![other],
    })
}

/// Every surface a chat holds, in its messages and then in its turns.
fn chat_surfaces(state: &bk_state::State, chat: &Chat) -> Vec<(String, Value, Holder)> {
    let mut found: Vec<(String, Value, Holder)> = Vec::new();
    let mut hold = |id: String, surface: Value, holder: Holder| {
        if let Some(slot) = found.iter_mut().find(|(known, _, _)| *known == id) {
            *slot = (id, surface, holder);
        } else {
            found.push((id, surface, holder));
        }
    };
    for (index, message) in chat.messages.iter().enumerate() {
        for surface in message.extra.get("a2uiSurfaces").and_then(Value::as_array).into_iter().flatten() {
            if let Some(id) = surface.text("surfaceId").filter(|id| !id.is_empty()) {
                hold(id.to_owned(), surface.clone(), Holder::Message(index));
            }
        }
    }
    for run in state.runs().iter().filter(|run| run.chat_id == chat.id) {
        for surface in run.extra.get("a2uiSurfaces").and_then(Value::as_array).into_iter().flatten() {
            if let Some(id) = surface.text("surfaceId").filter(|id| !id.is_empty()) {
                hold(id.to_owned(), surface.clone(), Holder::Run(run.id.clone()));
            }
        }
    }
    found
}

/// A card-only message's text, after its surfaces changed: follows the visible surfaces, or goes silent.
fn refresh_card_summary(message: &mut Message) {
    if !message.extra.get("textFromCards").is_some_and(bk_base::json::truthy) {
        return;
    }
    let visible: Vec<Value> = message
        .extra
        .get("a2uiSurfaces")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter(|surface| bk_base::json::truthy(surface) && !surface.truthy("deleted")).cloned().collect())
        .unwrap_or_default();
    if !visible.is_empty() {
        let text = visible.iter().map(|surface| summarize_a2ui_surface(surface, None).text).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n");
        message.text = Some(if text.is_empty() { "Interactive UI".to_owned() } else { text });
        return;
    }
    let other = message.extra.get("actionCard").is_some_and(bk_base::json::truthy)
        || message.attachments.as_ref().is_some_and(|list| !list.is_empty())
        || message.extra.get("mentions").and_then(Value::as_array).is_some_and(|list| !list.is_empty());
    if !other && message.extra.get("a2uiSurfaces").is_some_and(Value::is_array) {
        message.text = Some(SILENT.to_owned());
        message.extra.remove("textFromCards");
    }
}

/// Takes a surface that moved to a newer message off its old one.
fn detach_promoted(message: &mut Message, surface_id: &str) {
    let Some(list) = message.extra.get("a2uiSurfaces").and_then(Value::as_array).cloned() else { return };
    let remaining: Vec<Value> = list.iter().filter(|surface| surface.text("surfaceId") != Some(surface_id)).cloned().collect();
    if remaining.len() == list.len() {
        return;
    }
    if remaining.is_empty() {
        message.extra.remove("a2uiSurfaces");
    } else {
        message.extra.insert("a2uiSurfaces".into(), Value::Array(remaining));
    }
    refresh_card_summary(message);
    let has_content = message
        .extra
        .get("a2uiSurfaces")
        .and_then(Value::as_array)
        .is_some_and(|list| list.iter().any(|surface| bk_base::json::truthy(surface) && !surface.truthy("deleted")))
        || message.extra.get("actionCard").is_some_and(bk_base::json::truthy)
        || message.attachments.as_ref().is_some_and(|list| !list.is_empty())
        || message.extra.get("mentions").and_then(Value::as_array).is_some_and(|list| !list.is_empty());
    if message.extra.get("textFromCards").is_some_and(bk_base::json::truthy) && !has_content {
        message.text = Some(SILENT.to_owned());
        message.extra.remove("textFromCards");
    }
}

/// Resolves an output step's `a2ui` with the run's fields and applies it to the chat's surfaces. The chat's old messages are
/// changed in place where a surface was deleted or moved to the new message.
fn resolve_output_a2ui(
    config: &Value,
    context: &Value,
    workflow: &Value,
    run: &Value,
    bot_id: &str,
    state: &mut bk_state::State,
    chat_id: &str,
) -> Result<Built, bk_base::Error> {
    let mut on_action = Value::Null;
    let mut target_workflow: Option<String> = None;
    let mut dispatch: Option<Value> = None;
    let mut allow_members = false;
    let mut decisions: Option<Value> = None;
    let mut decision: Option<String> = None;
    let mut raw: Option<Vec<Value>> = None;
    match config {
        Value::String(text) => raw = Some(parse_messages(&trimmed(resolve(text, context)))?),
        Value::Array(_) => raw = resolve_deep(config, context, 0).as_array().cloned(),
        Value::Object(_) => {
            on_action = config.at("onAction").clone();
            target_workflow = config.at("targetWorkflowId").as_str().map(js::trim).filter(|id| !id.is_empty()).map(str::to_owned);
            allow_members = config.at("allowMembers").as_bool() == Some(true);
            if config.at("decisions").is_object() {
                decisions = Some(resolve_deep(config.at("decisions"), context, 0));
            }
            if let Some(text) = config.at("decision").as_str().filter(|text| !js::trim(text).is_empty()) {
                decision = Some(trimmed(resolve(text, context)));
            }
            if config.at("dispatch").is_object() {
                dispatch = Some(resolve_deep(config.at("dispatch"), context, 0));
            }
            match config.at("messages") {
                Value::String(text) => raw = Some(parse_messages(&trimmed(resolve(text, context)))?),
                Value::Array(_) => raw = resolve_deep(config.at("messages"), context, 0).as_array().cloned(),
                _ if config.at("version").as_str() == Some("1.0") => raw = Some(vec![resolve_deep(config, context, 0)]),
                _ => {}
            }
        }
        _ => {}
    }
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else { return Err(bk_base::Error::new("Output a2ui resolved to no A2UI v1.0 messages.")) };
    // A surface that this chat already holds gets a new id, unless the message updates it.
    let entries = {
        let Some(chat) = state.chat(chat_id) else { return Err(bk_base::Error::new("Chat not found.")) };
        chat_surfaces(state, chat)
    };
    let existing: Vec<Value> = entries.iter().map(|(_, surface, _)| surface.clone()).collect();
    let used: Vec<&str> = existing.iter().filter(|surface| !surface.truthy("deleted")).filter_map(|surface| surface.text("surfaceId")).collect();
    let mut renamed: Vec<(String, String)> = Vec::new();
    let run_id = run.text("id").unwrap_or_default();
    let normalized: Vec<Value> = raw
        .iter()
        .map(|message| {
            let mut message = message.clone();
            if let Some(id) = message.at("createSurface").text("surfaceId").filter(|id| !id.is_empty() && used.contains(id)).map(str::to_owned) {
                let next = format!("{id}-{}", js::head(run_id, 8));
                renamed.push((id, next.clone()));
                message.put_path(&["createSurface", "surfaceId"], next);
                return message;
            }
            for key in ["updateComponents", "updateDataModel", "deleteSurface"] {
                if let Some(next) = message.at(key).text("surfaceId").and_then(|id| renamed.iter().find(|(from, _)| from == id)).map(|(_, to)| to.clone()) {
                    message.put_path(&[key, "surfaceId"], next);
                    return message;
                }
            }
            message
        })
        .collect();
    let mut meta = json!({"workflowId": workflow.at("id"), "workflowName": workflow.at("name"), "runId": run.at("id")});
    if bk_base::json::truthy(&on_action) && on_action.as_str() != Some("bot") {
        meta.put("onAction", on_action);
    }
    if let Some(id) = target_workflow {
        meta.put("targetWorkflowId", id);
    }
    if let Some(decisions) = decisions {
        meta.put("decisions", decisions);
    }
    if let Some(decision) = decision {
        meta.put("decision", decision);
    }
    let apply_meta =
        ApplyMeta { bot_id: Some(bot_id.to_owned()), workflow: Some(meta), allow_members, dispatch, now: Some(now_ms() as f64), ..ApplyMeta::default() };
    let applied = apply_a2ui_messages(&existing, &Value::Array(normalized), &apply_meta, &ApplyOptions::default())?;
    let deleted: Vec<&String> = applied.deleted_ids.iter().collect();
    let mut promoted: Vec<Value> = Vec::new();
    let mut seen: Vec<&String> = Vec::new();
    let find = |id: &str| entries.iter().find(|(known, _, _)| known == id);
    let surface_of = |id: &str| applied.surfaces.iter().find(|(known, _)| known == id).map(|(_, surface)| surface.clone());
    // Deleted surfaces stay hidden in place and don't come back into the chat.
    for id in &applied.deleted_ids {
        if let (Some((_, _, holder)), Some(next)) = (find(id), surface_of(id)) {
            match holder {
                Holder::Message(index) => {
                    if let Some(message) = state.chat_mut(chat_id).and_then(|chat| chat.messages.get_mut(*index)) {
                        if let Some(list) = message.extra.get_mut("a2uiSurfaces").and_then(Value::as_array_mut)
                            && let Some(slot) = list.iter_mut().find(|surface| surface.text("surfaceId") == Some(id.as_str()))
                        {
                            *slot = next;
                        }
                        refresh_card_summary(message);
                    }
                }
                Holder::Run(run_id) => {
                    if let Some(list) = state.run_mut(run_id).and_then(|run| run.extra.get_mut("a2uiSurfaces")).and_then(Value::as_array_mut)
                        && let Some(slot) = list.iter_mut().find(|surface| surface.text("surfaceId") == Some(id.as_str()))
                    {
                        *slot = next;
                    }
                }
            }
        }
    }
    // Updated surfaces move to the new message, so the card lands at the bottom of the chat.
    for id in &applied.updated_ids {
        if deleted.contains(&id) || seen.contains(&id) {
            continue;
        }
        let Some(next) = surface_of(id).filter(|next| !next.truthy("deleted")) else { continue };
        if let Some((_, _, holder)) = find(id) {
            match holder {
                Holder::Message(index) => {
                    if let Some(message) = state.chat_mut(chat_id).and_then(|chat| chat.messages.get_mut(*index)) {
                        detach_promoted(message, id);
                    }
                }
                Holder::Run(run_id) => {
                    if let Some(list) = state.run_mut(run_id).and_then(|run| run.extra.get_mut("a2uiSurfaces")).and_then(Value::as_array_mut)
                        && let Some(at) = list.iter().position(|surface| surface.text("surfaceId") == Some(id.as_str()))
                    {
                        list.remove(at);
                    }
                }
            }
        }
        promoted.push(next);
        seen.push(id);
    }
    let created: Vec<Value> = applied
        .created_ids
        .iter()
        .filter_map(|id| surface_of(id))
        .filter(|surface| !surface.truthy("deleted") && !seen.iter().any(|id| surface.text("surfaceId") == Some(id.as_str())))
        .collect();
    let mut surfaces: Vec<Value> = promoted.into_iter().chain(created).collect();
    // Only a new workflow output renews the prompt; a person's edits also change updatedAt.
    for surface in &mut surfaces {
        let at = surface.at("updatedAt").clone();
        surface.put("promptAt", at);
    }
    let fallback_text =
        surfaces.iter().map(|surface| summarize_a2ui_surface(surface, None).text).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n");
    Ok(Built { surfaces, updated: applied.updated_ids, deleted: applied.deleted_ids, fallback_text })
}

/// Sets a value deep in an object.
trait PutPath {
    fn put_path(&mut self, path: &[&str], value: impl Into<Value>);
}

impl PutPath for Value {
    fn put_path(&mut self, path: &[&str], value: impl Into<Value>) {
        let Some((last, parents)) = path.split_last() else { return };
        let mut at = self;
        for key in parents {
            let Some(next) = at.get_mut(*key) else { return };
            at = next;
        }
        at.put(last, value);
    }
}

fn first_nonempty_line(lines: &[&str]) -> Option<usize> {
    lines.iter().position(|line| !js::trim(line).is_empty())
}

/// What a line is as a title: without the marks of a heading, a quote, a list or code at its start.
fn title_of_line(line: &str) -> String {
    let units: Vec<char> = line.chars().collect();
    let mut at = 0;
    while at < units.len() && (matches!(units[at], '#' | '>' | '*' | '-' | '`') || js::is_space(units[at])) {
        at += 1;
    }
    let rest: String = units[at..].iter().collect();
    js::head(js::trim(&rest), 120).to_owned()
}

impl Workflows {
    /// Executes an Output step with its fields resolved: chat, Today, notification, GitHub or task.
    pub(crate) async fn execute_output_node(self: &Arc<Self>, workflow: &Value, run_id: &str, node: &Value) -> Stepped {
        let ws = self.ws()?;
        let run = self.read_run(&ws, run_id).ok_or_else(|| failure("Workflow run not found."))?;
        let config = if node.at("config").is_object() { node.at("config").clone() } else { Value::Object(Map::new()) };
        let destination = config.text("destination").filter(|destination| OUTPUT_DESTINATIONS.contains(destination)).unwrap_or("chat");
        let around = self.around();
        if destination == "task" {
            return self.execute_task_output(workflow, &run, node).await;
        }
        if destination == "github" {
            let asker = {
                let (this, model, run_id) = (self.clone(), config.at("model").clone(), run_id.to_owned());
                let run_for_frame = run.clone();
                let inner = model_asker(&this, model, run_id);
                Arc::new(move |prompt: String| inner(frame_external_prompt(&prompt, &run_for_frame))) as crate::collab::AskModel
            };
            let pass = {
                let pass = js::to_number(run.at("retryPass"));
                if pass.is_nan() { 0 } else { pass as i64 }
            };
            let input = GithubOutput {
                workflow: workflow.clone(),
                run: run.clone(),
                node: node.clone(),
                pass,
                allow_uncertain_retry: run.at("allowUncertainRetry").as_bool() == Some(true),
            };
            let value = around.github.output(&ws, input, asker).await?;
            return Ok(Outcome::Done(Done {
                summary: value.text("summary").map(str::to_owned),
                outputs: value.get("outputs").filter(|outputs| outputs.is_object()).cloned(),
                chat_id: value.text("chatId").map(str::to_owned),
                ..Done::default()
            }));
        }
        let context = run.at("context");
        let name = js::string(workflow.at("name"));
        let template = if bk_base::json::truthy(config.at("template")) { js::string(config.at("template")) } else { String::new() };
        let text = trimmed(resolve(&template, context));
        let title = {
            let raw = if bk_base::json::truthy(config.at("title")) { js::string(config.at("title")) } else { name.clone() };
            let resolved = trimmed(resolve(&raw, context));
            if resolved.is_empty() { name.clone() } else { resolved }
        };
        let has_card = destination == "chat" && config.at("card").is_object();
        let has_a2ui = destination == "chat"
            && match config.at("a2ui") {
                Value::Null => false,
                Value::String(text) => !js::trim(text).is_empty(),
                _ => true,
            };
        if !has_card && !has_a2ui && text.is_empty() {
            return Err(failure("Output message resolved to empty text."));
        }
        if destination == "chat" {
            let bot = self.resolve_bot_for_node(&ws, node)?;
            let bots: Vec<(String, String)> = ws.read().bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect();
            let now = now_ms();
            let mut state = ws.write();
            let wanted = config.text("chatId").filter(|id| !id.is_empty());
            let found = match wanted {
                Some(id) => state.chat(id).map(|chat| chat.id.clone()),
                None => None,
            };
            let found = found.filter(|_| wanted.is_some()).or_else(|| {
                if wanted.is_some() {
                    return None;
                }
                let chats = state.chats();
                chats
                    .iter()
                    .find(|chat| chat.bot_id == bot.id && chat.main == Some(true) && chat.created_by.as_deref().is_none_or(str::is_empty))
                    .or_else(|| {
                        chats.iter().find(|chat| {
                            chat.bot_id == bot.id
                                && chat.archived != Some(true)
                                && chat.panel_id.as_deref().is_none_or(str::is_empty)
                                && chat.workflow_id.as_deref().is_none_or(str::is_empty)
                                && !chat.schedules.as_ref().is_some_and(|routines| routines.iter().any(|routine| routine.truthy("routine")))
                        })
                    })
                    .map(|chat| chat.id.clone())
            });
            let chat_id = match found {
                Some(id) => id,
                None if wanted.is_some() => return Err(failure("Output step has no chat to post to.")),
                None => {
                    let chat = Chat {
                        id: bk_base::uuid(),
                        bot_id: bot.id.clone(),
                        title: Some(name.clone()),
                        time: now,
                        created_at: Some(now),
                        established: Some(false),
                        ..Chat::default()
                    };
                    let id = chat.id.clone();
                    state.add_chat(chat);
                    id
                }
            };
            let mut action_card: Option<Value> = None;
            let mut surfaces: Option<Vec<Value>> = None;
            let mut final_text = text.clone();
            let mut text_from_cards = false;
            if has_card {
                let built = resolve_output_card(config.at("card"), context, &title, &text, &bots);
                action_card = Some(built.action_card);
                if text.is_empty() {
                    final_text = built.fallback_text;
                }
            }
            let chat_title = state.chat(&chat_id).and_then(|chat| chat.title.clone()).filter(|title| !title.is_empty());
            let shown_title = chat_title.unwrap_or_else(|| bot.name.clone());
            if has_a2ui {
                let built = resolve_output_a2ui(config.at("a2ui"), context, workflow, &run, &bot.id, &mut state, &chat_id)?;
                if !built.surfaces.is_empty() {
                    surfaces = Some(built.surfaces.clone());
                }
                if final_text.is_empty() && surfaces.is_some() {
                    text_from_cards = true;
                }
                if final_text.is_empty() {
                    final_text = if built.fallback_text.is_empty() { title.clone() } else { built.fallback_text.clone() };
                }
                if surfaces.is_none() && action_card.is_none() && text.is_empty() && (!built.updated.is_empty() || !built.deleted.is_empty()) {
                    return Ok(Outcome::Done(Done {
                        chat_id: Some(chat_id),
                        summary: Some(format!("Updated A2UI surface in {shown_title}")),
                        ..Done::default()
                    }));
                }
            }
            let mut message = Message { role: "assistant".into(), text: Some(final_text.clone()), time: Some(now), ..Message::default() };
            message.extra.insert("fromWorkflow".into(), json!({"workflowId": workflow.at("id"), "workflowName": workflow.at("name"), "runId": run.at("id")}));
            if let Some(card) = action_card {
                message.extra.insert("actionCard".into(), card);
            }
            if let Some(surfaces) = surfaces {
                message.extra.insert("a2uiSurfaces".into(), Value::Array(surfaces));
            }
            if text_from_cards {
                message.extra.insert("textFromCards".into(), Value::Bool(true));
            }
            let Some(chat) = state.chat_mut(&chat_id) else { return Err(failure("Chat not found.")) };
            chat.messages.push(message);
            chat.time = now;
            chat.unread = Some(true);
            let mut posted: Vec<Value> = chat.extra.get("posted").and_then(Value::as_array).cloned().unwrap_or_default();
            posted.push(json!({"from": workflow.at("name"), "text": final_text, "time": now}));
            if posted.len() > 10 {
                posted.drain(..posted.len() - 10);
            }
            chat.extra.insert("posted".into(), Value::Array(posted));
            drop(state);
            ws.tell(Event::ChatPosted { chat: chat_id.clone(), about: json!({"bot": bot.id, "from": workflow.at("name"), "text": final_text}) });
            return Ok(Outcome::Done(Done { chat_id: Some(chat_id), summary: Some(format!("Posted to {shown_title}")), ..Done::default() }));
        }
        if matches!(destination, "feed" | "idea" | "goal") {
            let bot = self.resolve_bot_for_node(&ws, node)?;
            let lines: Vec<&str> = text.split('\n').collect();
            let first = first_nonempty_line(&lines);
            let derived_title = first.map_or_else(|| title.clone(), |at| title_of_line(lines[at]));
            let derived_body = first.map_or_else(|| text.clone(), |at| js::trim(&lines[at + 1..].join("\n")).to_owned());
            let has_title = bk_base::json::truthy(config.at("title"));
            let shown_title = if has_title || derived_title.is_empty() { title.clone() } else { derived_title };
            let body = if has_title || derived_body.is_empty() { text.clone() } else { derived_body };
            let mut item = json!({"kind": destination, "title": js::head(&shown_title, 120), "body": body});
            if destination == "goal" && config.text("category").is_some_and(|category| GOAL_CATEGORIES.contains(&category)) {
                item.put("category", config.at("category").clone());
            }
            let posted = around.board.post(&ws, &bot.id, item)?;
            return Ok(Outcome::Done(Done { summary: Some(format!("Posted to Today {destination} ({})", js::string(posted.at("title")))), ..Done::default() }));
        }
        if destination == "notification" {
            let fresh = self.read_run(&ws, run_id).unwrap_or(run.clone());
            ws.tell(Event::Told {
                name: "workflow.notify",
                about: json!({"workflow": sanitize_workflow(workflow), "run": fresh, "node": node, "title": title, "body": text}),
            });
            let channels: Vec<Value> = config.at("channels").as_array().cloned().unwrap_or_default();
            if channels.is_empty() || !around.channels.can_notify() {
                return Ok(Outcome::Done(Done { summary: Some(format!("Sent notification: {title}")), ..Done::default() }));
            }
            let results = around.channels.notify_workflow_step(&channels, &title, &text, run_id).await;
            let sent = results.iter().filter(|result| result.truthy("ok")).count();
            let failed: Vec<&Value> = results.iter().filter(|result| !result.truthy("ok")).collect();
            // A send that fails is in the step and in the channel's log. It never fails the workflow.
            let reasons = failed.iter().map(|result| result.at("reason").clone()).collect::<Vec<_>>();
            let failures = if failed.is_empty() { String::new() } else { format!("; {}", crate::structured::join(&reasons, ", ")) };
            return Ok(Outcome::Done(Done {
                summary: Some(format!("Sent notification: {title} (channels: {sent}/{} sent{failures})", results.len())),
                channel_notifications: Some(results),
                ..Done::default()
            }));
        }
        Err(failure(format!("Unknown output destination \"{destination}\".")))
    }

    /// A Task output step: makes a task, moves one, changes its roles, or adds a working note. A workflow with a project acts
    /// only on that project's tasks. What it makes is recorded as the workflow's own.
    async fn execute_task_output(self: &Arc<Self>, workflow: &Value, run: &Value, node: &Value) -> Stepped {
        let ws = self.ws()?;
        let around = self.around();
        let config = if node.at("config").is_object() { node.at("config").clone() } else { Value::Object(Map::new()) };
        let action = config.text("action").filter(|action| WORKFLOW_TASK_ACTIONS.contains(action)).unwrap_or("create");
        let context = run.at("context");
        let r = |value: &Value, max: usize| match value {
            Value::String(text) => js::head(js::trim(&resolve(text, context)), max).to_owned(),
            _ => String::new(),
        };
        let wf_id = workflow.text("id").unwrap_or_default().to_owned();
        let tasks = &around.tasks;
        let target = |id: &Value| -> Result<Value, bk_base::Error> {
            let id = r(id, 200);
            let task = tasks.get(&ws.read(), &id)?;
            if workflow.truthy("projectId") && task.at("projectId") != workflow.at("projectId") {
                return Err(bk_base::Error::new("This workflow acts only on its project's tasks."));
            }
            Ok(task)
        };
        let actor_value = |key: &str| -> Result<Option<Option<Value>>, bk_base::Error> {
            if !config.has(key) {
                return Ok(None);
            }
            Ok(Some(self.task_actor(&ws, &around, config.at(key), &r)?))
        };
        let lineage_of = |actor: Option<&Value>, task: Option<&str>| {
            let external = actor.filter(|actor| actor.text("kind") == Some("external")).and_then(|actor| actor.text("id")).map(external_by_ref);
            advance_lineage(run.at("lineage"), Some(&wf_id), task, external.as_deref())
        };
        match action {
            "create" => {
                check_workflow_output_task_cycle(run, None, "create").map_err(failure)?;
                let project_id = workflow
                    .text("projectId")
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .or_else(|| Some(r(config.at("projectId"), 200)).filter(|id| !id.is_empty()));
                let parent = Some(r(config.at("parentId"), 200)).filter(|id| !id.is_empty());
                let status = if config.text("status") == Some("ready") { "ready" } else { "later" };
                let reviewers = match config.at("reviewers").as_array() {
                    Some(list) => {
                        let mut resolved = Vec::new();
                        for item in list {
                            if let Some(Some(actor)) = Some(self.task_actor(&ws, &around, item, &r)?) {
                                resolved.push(actor);
                            }
                        }
                        Some(normalize_list(&Value::Array(resolved))?)
                    }
                    None => None,
                };
                let assignee = actor_value("assignee")?.flatten();
                let next = lineage_of(assignee.as_ref(), None);
                let mut input = Map::new();
                let title = r(config.at("title"), 160);
                input.put("title", if title.is_empty() { js::string(workflow.at("name")) } else { title });
                input.put("body", r(config.at("template"), 100_000));
                if let Some(assignee) = &assignee {
                    input.put("assignee", assignee.clone());
                    input.put("botId", if assignee.text("kind") == Some("bot") { assignee.at("id").clone() } else { Value::Null });
                }
                if let Some(orchestrator) = actor_value("orchestrator")? {
                    input.put("orchestrator", orchestrator.unwrap_or(Value::Null));
                }
                if let Some(reviewers) = reviewers {
                    input.put("reviewers", reviewers);
                }
                input.put("priority", config.text("priority").filter(|priority| ["low", "normal", "high", "urgent"].contains(priority)).unwrap_or("normal"));
                input.put("status", status);
                if let Some(project) = project_id {
                    input.put("projectId", project);
                }
                if let Some(parent) = parent {
                    input.put("parentId", parent);
                }
                if config.has("pipelineId") {
                    let pipeline = config.at("pipelineId");
                    input.put("pipelineId", if bk_base::json::truthy(pipeline) { pipeline.clone() } else { Value::Null });
                }
                input.put("externalLineage", next);
                let id = tasks.save(&ws, Value::Object(input), &format!("workflow:{wf_id}"))?;
                let made = tasks.get(&ws.read(), &id)?;
                Ok(Outcome::Done(Done {
                    outputs: Some(json!({"taskId": id})),
                    summary: Some(format!("Created task {}", js::string(made.at("title")))),
                    ..Done::default()
                }))
            }
            "move" => {
                let task = target(config.at("taskId"))?;
                let task_id = js::string(task.at("id"));
                let status = r(config.at("status"), 20);
                check_workflow_output_task_cycle(run, Some(&task_id), if status == "done" || status == "archived" { "terminal" } else { "move" })
                    .map_err(failure)?;
                let next = advance_lineage(run.at("lineage"), Some(&wf_id), Some(&task_id), None);
                let note = r(config.at("note"), 4000);
                let staged = config.truthy("stageId") && tasks.has_pipeline(&ws.read(), &task);
                let title = js::string(task.at("title"));
                if staged {
                    tasks.move_to_stage(&ws, &task_id, &r(config.at("stageId"), 80), &note, &next)?;
                    let stage = tasks.stage_name(&ws.read(), &task).unwrap_or_else(|| "Done".to_owned());
                    return Ok(Outcome::Done(Done {
                        outputs: Some(json!({"taskId": task_id})),
                        summary: Some(format!("Moved {title} to {stage}")),
                        ..Done::default()
                    }));
                }
                tasks.move_to(&ws, &task_id, &status, &note, &next).await?;
                Ok(Outcome::Done(Done { outputs: Some(json!({"taskId": task_id})), summary: Some(format!("Moved {title} to {status}")), ..Done::default() }))
            }
            "assign" => {
                let task = target(config.at("taskId"))?;
                let task_id = js::string(task.at("id"));
                check_workflow_output_task_cycle(run, Some(&task_id), "assign").map_err(failure)?;
                let mut patch = Map::new();
                let assignee = actor_value("assignee")?;
                if let Some(assignee) = &assignee {
                    patch.put("assignee", assignee.clone().unwrap_or(Value::Null));
                }
                if let Some(orchestrator) = actor_value("orchestrator")? {
                    patch.put("orchestrator", orchestrator.unwrap_or(Value::Null));
                }
                if let Some(list) = config.at("reviewers").as_array() {
                    let mut resolved = Vec::new();
                    for item in list {
                        if let Some(actor) = self.task_actor(&ws, &around, item, &r)? {
                            resolved.push(actor);
                        }
                    }
                    patch.put("reviewers", normalize_list(&Value::Array(resolved))?);
                }
                if let Some(verifier) = actor_value("verifier")? {
                    patch.put("verifier", verifier.unwrap_or(Value::Null));
                }
                if task.text("status") == Some("working")
                    && !around.tasks.is_stopped_idle(&ws.read(), &task)
                    && let Some(next) = &assignee
                {
                    let current = if task.at("assignee").is_object() {
                        Some((task.at("assignee").text("kind").map(str::to_owned), task.at("assignee").text("id").map(str::to_owned)))
                    } else {
                        task.text("botId").map(|bot| (Some("bot".to_owned()), Some(bot.to_owned())))
                    };
                    let current = current.unwrap_or((None, None));
                    let wanted = next.as_ref().map_or((None, None), |next| (next.text("kind").map(str::to_owned), next.text("id").map(str::to_owned)));
                    if current != wanted {
                        return Err(failure("That task is running. Assign it when it stops."));
                    }
                }
                let lineage = lineage_of(assignee.as_ref().and_then(Option::as_ref), Some(&task_id));
                let mut input = json!({"id": task_id, "title": task.at("title"), "body": task.at("body"), "priority": task.at("priority")});
                for (key, value) in patch {
                    input.put(&key, value);
                }
                input.put("externalLineage", lineage);
                around.tasks.save(&ws, input, "system")?;
                Ok(Outcome::Done(Done {
                    outputs: Some(json!({"taskId": task_id})),
                    summary: Some(format!("Changed the roles of {}", js::string(task.at("title")))),
                    ..Done::default()
                }))
            }
            _ => {
                let task = target(config.at("taskId"))?;
                let text = r(config.at("template"), 600);
                if text.is_empty() {
                    return Err(failure("The note's text resolved to nothing."));
                }
                let kind = config.text("noteKind").filter(|kind| ["finding", "decision", "blocker", "handoff"].contains(kind)).unwrap_or("finding");
                let bot = self.resolve_bot_for_node(&ws, node)?;
                let note = around.tasks.add_note(&ws, kind, &text, &bot.id, &task, run.text("id").unwrap_or_default())?;
                Ok(Outcome::Done(Done {
                    outputs: Some(json!({"taskId": task.at("id"), "noteId": note.unwrap_or_default()})),
                    summary: Some(format!("Added a {kind} note to {}", js::string(task.at("title")))),
                    ..Done::default()
                }))
            }
        }
    }

    /// A task's actor from what a step says: a bot or person by name or id, an outside agent, or a `{ kind, id }`.
    /// `None` is an empty choice.
    fn task_actor(
        &self,
        ws: &Arc<bk_core::Workspace>,
        around: &crate::collab::Around,
        value: &Value,
        r: &dyn Fn(&Value, usize) -> String,
    ) -> Result<Option<Value>, bk_base::Error> {
        if value.is_null() || value.as_str() == Some("") {
            return Ok(None);
        }
        let raw = match value {
            Value::String(_) => Value::String(r(value, 200)),
            other => other.clone(),
        };
        if let Some(text) = raw.as_str() {
            if text.to_lowercase().starts_with("external:") {
                return around.external.find_by_ref(text, false);
            }
            let state = ws.read();
            if let Some(bot) = state.bots().iter().find(|bot| bot.id == text || bot.name.to_lowercase() == text.to_lowercase()) {
                return Ok(Some(json!({"kind": "bot", "id": bot.id})));
            }
            if text == "owner" || text == "person" {
                return Ok(Some(json!({"kind": "person", "id": "owner"})));
            }
            if let Some(person) = around
                .tasks
                .people(&state)
                .iter()
                .find(|person| person.text("id") == Some(text) || person.text("name").is_some_and(|name| name.to_lowercase() == text.to_lowercase()))
            {
                return Ok(Some(json!({"kind": "person", "id": person.at("id")})));
            }
            drop(state);
            if let Some(external) = around.external.find_by_ref(text, text.starts_with('@'))? {
                return Ok(Some(external));
            }
            return Err(bk_base::Error::new(format!("No bot, person, or external agent is called “{text}”.")));
        }
        Ok(normalize_actor(Some(&raw), true, "actor")?.map(actor_value))
    }
}

fn actor_value(actor: Actor) -> Value {
    json!({"kind": actor.kind, "id": actor.id})
}

fn normalize_list(list: &Value) -> Result<Value, bk_base::Error> {
    let actors = bk_team::task_roles::normalize_actor_list(Some(list), false, 20, "reviewers")?.unwrap_or_default();
    Ok(Value::Array(actors.into_iter().map(actor_value).collect()))
}

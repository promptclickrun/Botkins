//! Where the A2UI surfaces of a chat are kept (on its messages, and on the runs that made them), and how
//! a finished turn moves its cards onto the reply. It follows the first half of `a2ui-host.mjs`
//! (`collectChatSurfaces`, `findChatSurface`, `refreshCardSummary`, `summarizeLegacyCard`,
//! `attachRunLegacyCards`, `detachPromotedA2uiSurface`, `attachRunA2uiSurfaces`).
//!
//! A surface is a JSON object; a message keeps its own in `a2uiSurfaces`, a run the ones its turn made
//! so far in `a2uiSurfaces` (and the ids of old cards it changed in `a2uiUpdatedIds`).

use bk_a2ui::summary::summarize_a2ui_surface;
use bk_base::{Json, JsonMut, Value, js, json, now_ms};
use bk_state::{Chat, Message, Run, State};
use bk_talk::silent_reply::{SILENT, is_silent_message};

/// Where a surface lives.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    /// On the message at this index of the chat.
    Message(usize),
    /// On the run of this id, because its turn is not over.
    Run(String),
}

/// A surface found in a chat, and where.
#[derive(Clone, Debug)]
pub struct Found {
    /// The surface as it is stored.
    pub surface: Value,
    /// What holds it.
    pub place: Place,
}

fn has_id(surface: &Value) -> Option<&str> {
    surface.as_object().and_then(|map| map.filled("surfaceId"))
}

/// Every surface a chat holds, by id, in the order they were first met: those of its messages, then
/// those of its runs (a later one of the same id replaces an earlier one).
pub fn collect(state: &State, chat: &Chat) -> Vec<(String, Found)> {
    let mut found: Vec<(String, Found)> = Vec::new();
    let mut put = |id: &str, surface: &Value, place: Place| match found.iter_mut().find(|(held, _)| held == id) {
        Some((_, slot)) => *slot = Found { surface: surface.clone(), place },
        None => found.push((id.to_owned(), Found { surface: surface.clone(), place })),
    };
    for (index, message) in chat.messages.iter().enumerate() {
        for surface in message.extra.list("a2uiSurfaces") {
            if let Some(id) = has_id(surface) {
                put(id, surface, Place::Message(index));
            }
        }
    }
    for run in state.runs().iter().filter(|run| run.chat_id == chat.id) {
        for surface in run.extra.list("a2uiSurfaces") {
            if let Some(id) = has_id(surface) {
                put(id, surface, Place::Run(run.id.clone()));
            }
        }
    }
    found
}

/// One surface by id: the newest message that has it, else a run.
pub fn find(state: &State, chat: &Chat, surface_id: &str) -> Option<Found> {
    for index in (0..chat.messages.len()).rev() {
        let Some(message) = chat.messages.get(index) else { continue };
        if let Some(surface) = message.extra.list("a2uiSurfaces").iter().find(|surface| surface.text("surfaceId") == Some(surface_id)) {
            return Some(Found { surface: surface.clone(), place: Place::Message(index) });
        }
    }
    for run in state.runs().iter().filter(|run| run.chat_id == chat.id) {
        if let Some(surface) = run.extra.list("a2uiSurfaces").iter().find(|surface| surface.text("surfaceId") == Some(surface_id)) {
            return Some(Found { surface: surface.clone(), place: Place::Run(run.id.clone()) });
        }
    }
    None
}

/// Puts a changed surface where `found` says it is (the same index of its list). Does nothing when it
/// is gone. Gives whether it was stored.
pub fn replace(state: &mut State, chat: &str, place: &Place, surface: Value) -> bool {
    let Some(id) = surface.text("surfaceId").map(str::to_owned) else { return false };
    let swap = |list: &mut Vec<Value>| match list.iter_mut().find(|held| held.text("surfaceId") == Some(id.as_str())) {
        Some(slot) => {
            *slot = surface.clone();
            true
        }
        None => false,
    };
    match place {
        Place::Message(index) => state
            .chat_mut(chat)
            .and_then(|chat| chat.messages.get_mut(*index))
            .is_some_and(|message| message.extra.get("a2uiSurfaces").is_some() && swap(message.extra.list_mut("a2uiSurfaces"))),
        Place::Run(run) => state.run_mut(run).is_some_and(|run| run.extra.get("a2uiSurfaces").is_some() && swap(run.extra.list_mut("a2uiSurfaces"))),
    }
}

/// The text of a message that only repeats its cards follows them; this renews it. A message whose cards are
/// all gone and that holds nothing else becomes silent.
pub fn refresh_card_summary(message: &mut Message) {
    if !message.extra.truthy("textFromCards") {
        return;
    }
    let visible: Vec<&Value> = message.extra.list("a2uiSurfaces").iter().filter(|surface| surface.is_object() && !surface.truthy("deleted")).collect();
    if !visible.is_empty() {
        let joined = visible.iter().map(|surface| summarize_a2ui_surface(surface, None).text).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n");
        message.text = Some(if joined.is_empty() { "Interactive UI".to_owned() } else { joined });
        return;
    }
    if !has_other_content(message) && message.extra.get("a2uiSurfaces").is_some_and(Value::is_array) {
        message.text = Some(SILENT.to_owned());
        message.extra.shift_remove("textFromCards");
    }
}

fn has_other_content(message: &Message) -> bool {
    message.extra.truthy("actionCard") || message.attachments.as_ref().is_some_and(|list| !list.is_empty()) || !message.extra.list("mentions").is_empty()
}

fn said(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js::trim(&js::string(value)).to_owned(),
    }
}

fn joined(parts: impl IntoIterator<Item = String>, by: &str) -> String {
    parts.into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(by)
}

/// One plain line about a `render_card` card (the first block that has something to say), under its title.
pub fn summarize_legacy_card(card: &Value) -> String {
    let Some(card) = card.as_object() else { return String::new() };
    let mut lines: Vec<String> = Vec::new();
    let title = card.get("title").and_then(Value::as_str).map(|title| js::trim(title).to_owned()).unwrap_or_default();
    if !title.is_empty() {
        lines.push(title);
    }
    for block in card.list("blocks") {
        let Some(block) = block.as_object() else { continue };
        let mut line = match block.text("type").unwrap_or_default() {
            "metric" => {
                let mut line = joined([said(block.get("label")), said(block.get("value"))], ": ");
                if block.truthy("note") && !said(block.get("note")).is_empty() {
                    line.push_str(&format!(" ({})", said(block.get("note"))));
                }
                line
            }
            "progress" => {
                let line = format!("{}: {}/{}", said(block.get("label")), undefined_or(block.get("value")), undefined_or(block.get("max")));
                match line.strip_prefix(':') {
                    Some(rest) => js::trim_start(rest).to_owned(),
                    None => line,
                }
            }
            "markdown" => {
                let text = match block.get("text") {
                    None | Some(Value::Null) => String::new(),
                    Some(text) => js::string(text),
                };
                text.split('\n').map(|line| js::trim(line).to_owned()).find(|line| !line.is_empty()).unwrap_or_default()
            }
            "list" => match block.get("items") {
                Some(Value::Array(items)) if !items.is_empty() => said(items.first()),
                _ => String::new(),
            },
            "badges" => match block.get("items") {
                Some(Value::Array(items)) => joined(items.iter().map(|item| said(item.get("label"))), " · "),
                _ => String::new(),
            },
            "table" => match block.get("rows").and_then(Value::as_array).and_then(|rows| rows.first()) {
                Some(Value::Array(row)) => joined(row.iter().map(|cell| said(Some(cell))), " · "),
                _ => String::new(),
            },
            "bars" => match block.get("items").and_then(Value::as_array) {
                Some(items) => {
                    let mut sorted: Vec<&Value> = items.iter().collect();
                    sorted.sort_by(|a, b| number_of(b).total_cmp(&number_of(a)));
                    match sorted.first() {
                        Some(top) if !top.is_null() => joined([said(top.get("label")), said(top.get("value"))], ": "),
                        _ => String::new(),
                    }
                }
                None => String::new(),
            },
            "line" => {
                let last = block
                    .get("series")
                    .and_then(Value::as_array)
                    .and_then(|series| series.first())
                    .and_then(|first| first.get("values"))
                    .and_then(Value::as_array)
                    .and_then(|values| values.last());
                match last {
                    Some(last) => joined([said(block.get("label")), said(Some(last))], ": "),
                    None => String::new(),
                }
            }
            _ => String::new(),
        };
        if !line.is_empty() {
            lines.push(std::mem::take(&mut line));
            break;
        }
    }
    let text = lines.join("\n");
    if text.is_empty() { "Card".to_owned() } else { text }
}

fn undefined_or(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js::string)
}

fn number_of(item: &Value) -> f64 {
    match item.get("value") {
        None | Some(Value::Null) => 0.0,
        Some(value) => js::to_number(value),
    }
}

/// Where a turn's replies of a run stand: the newest committed, non-interim, non-silent assistant message
/// of this run at or after `from` that is the bot's (or nobody's).
fn reply_of(chat: &Chat, run: &str, bot: Option<&str>, from: usize) -> Option<usize> {
    (from..chat.messages.len()).rev().find(|&index| {
        chat.messages.get(index).is_some_and(|message| {
            message.run_id.as_deref() == Some(run)
                && message.role == "assistant"
                && message.interim != Some(true)
                && !is_silent_message(message)
                && bot.is_none_or(|bot| message.bot_id.as_deref().is_none_or(|own| own.is_empty() || own == bot))
        })
    })
}

fn card_message(text: String, run: &str, bot: Option<&str>) -> Message {
    let mut message = Message {
        role: "assistant".into(),
        text: Some(text),
        time: Some(now_ms()),
        run_id: Some(run.to_owned()),
        bot_id: bot.filter(|bot| !bot.is_empty()).map(str::to_owned),
        ..Message::default()
    };
    message.extra.put("textFromCards", true);
    message
}

/// A turn that used `render_card` without writing anything still leaves a message holding a plain-text
/// version of its cards, so the places that only show text (watch, notifications, search) have it.
pub fn attach_legacy_cards(chat: &mut Chat, run: &Run, bot: Option<&str>, from: usize) {
    let cards = run.extra.list("cards");
    if cards.is_empty() || reply_of(chat, &run.id, bot, from).is_some() {
        return;
    }
    let fallback = joined(cards.iter().map(summarize_legacy_card), "\n\n");
    let text = if fallback.is_empty() { "Card".to_owned() } else { fallback };
    chat.messages.push(card_message(text, &run.id, bot));
}

/// Takes `surface_id` off a message whose card was moved to a newer reply. A message that only held
/// that card and nothing else turns silent, so no empty shell is shown.
pub fn detach_promoted(message: &mut Message, surface_id: &str) -> bool {
    let Some(Value::Array(list)) = message.extra.get("a2uiSurfaces") else { return false };
    let before = list.len();
    let remaining: Vec<Value> = list.iter().filter(|surface| surface.text("surfaceId") != Some(surface_id)).cloned().collect();
    if remaining.len() == before {
        return false;
    }
    if remaining.is_empty() {
        message.extra.shift_remove("a2uiSurfaces");
    } else {
        message.extra.insert("a2uiSurfaces".into(), Value::Array(remaining));
    }
    refresh_card_summary(message);
    let keeps = message.extra.list("a2uiSurfaces").iter().any(|surface| surface.is_object() && !surface.truthy("deleted")) || has_other_content(message);
    if message.extra.truthy("textFromCards") && !keeps {
        message.text = Some(SILENT.to_owned());
        message.extra.shift_remove("textFromCards");
    }
    true
}

/// Whether a run has cards that no message holds yet: new ones, or old ones it changed.
pub fn has_pending(run: &Run) -> bool {
    run.extra.list("a2uiSurfaces").iter().any(|surface| surface.is_object() && !surface.truthy("deleted")) || !run.extra.list("a2uiUpdatedIds").is_empty()
}

/// Moves the cards a finished turn made, and the old ones it changed, onto its committed reply, so a
/// changed card appears at the bottom of the chat again. With no reply of its own (a silent turn) a message
/// holding only the cards is added.
pub fn attach_run_surfaces(chat: &mut Chat, run: &mut Run, bot: Option<&str>, from: usize) {
    let created: Vec<Value> = run.extra.list("a2uiSurfaces").iter().filter(|surface| surface.is_object() && !surface.truthy("deleted")).cloned().collect();
    let mut updated: Vec<String> = Vec::new();
    for id in run.extra.list("a2uiUpdatedIds").iter().filter_map(Value::as_str) {
        if !updated.iter().any(|held| held == id) {
            updated.push(id.to_owned());
        }
    }
    if created.is_empty() && updated.is_empty() {
        run.extra.shift_remove("a2uiUpdatedIds");
        return;
    }
    let mut target = reply_of(chat, &run.id, bot, from);

    let created_ids: Vec<&str> = created.iter().filter_map(|surface| surface.text("surfaceId")).collect();
    let mut promoted: Vec<Value> = Vec::new();
    let mut sources: Vec<(usize, String)> = Vec::new();
    let mut remaining: Vec<String> = Vec::new();
    for id in &updated {
        if created_ids.contains(&id.as_str()) {
            continue;
        }
        let source = (0..chat.messages.len()).rev().find_map(|index| {
            let message = chat.messages.get(index)?;
            let surface = message
                .extra
                .list("a2uiSurfaces")
                .iter()
                .find(|surface| surface.is_object() && surface.text("surfaceId") == Some(id.as_str()) && !surface.truthy("deleted"))?;
            Some((index, surface.clone()))
        });
        let Some((index, surface)) = source else { continue };
        if bot.is_some_and(|bot| !bot.is_empty() && surface.filled("botId").is_some_and(|own| own != bot)) {
            remaining.push(id.clone());
            continue;
        }
        if Some(index) == target {
            continue;
        }
        promoted.push(surface);
        sources.push((index, id.clone()));
    }

    let surfaces: Vec<Value> = promoted.into_iter().chain(created.iter().cloned()).collect();
    let keep_updated = |run: &mut Run, remaining: Vec<String>| {
        if remaining.is_empty() {
            run.extra.shift_remove("a2uiUpdatedIds");
        } else {
            run.extra.insert("a2uiUpdatedIds".into(), json!(remaining));
        }
    };
    if surfaces.is_empty() {
        if created.is_empty() {
            run.extra.shift_remove("a2uiSurfaces");
        }
        keep_updated(run, remaining);
        return;
    }

    let index = match target.take() {
        Some(index) => index,
        None => {
            let text = joined(surfaces.iter().map(|surface| summarize_a2ui_surface(surface, None).text), "\n\n");
            chat.messages.push(card_message(if text.is_empty() { "Interactive UI".to_owned() } else { text }, &run.id, bot));
            chat.messages.len() - 1
        }
    };
    for (source, id) in &sources {
        if let Some(message) = chat.messages.get_mut(*source) {
            detach_promoted(message, id);
        }
    }
    let Some(message) = chat.messages.get_mut(index) else { return };
    let mut merged: Vec<Value> = message.extra.list("a2uiSurfaces").to_vec();
    for surface in surfaces {
        match merged.iter_mut().find(|held| held.text("surfaceId") == surface.text("surfaceId")) {
            Some(slot) => *slot = surface,
            None => merged.push(surface),
        }
    }
    message.extra.insert("a2uiSurfaces".into(), Value::Array(merged));
    refresh_card_summary(message);
    run.extra.shift_remove("a2uiSurfaces");
    keep_updated(run, remaining);
}

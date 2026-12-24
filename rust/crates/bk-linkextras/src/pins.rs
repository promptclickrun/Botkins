//! Private message pins ("message-pins-v1"). Follows `message-pins.mjs`.
//!
//! A pin belongs to the person who made it, not to the workspace chat, so it lives beside that
//! person's other chat marks in `team.views`.

use std::sync::Arc;

use bk_base::{Json, Map, Result, Value, js, now_ms};
use bk_core::{Workspace, people::chat_card};
use bk_methods::access::failure;
use bk_state::{Chat, Doc};
use bk_team::views::{in_chat, message_pins_of};
use parking_lot::Mutex;

use crate::{
    Link,
    util::{finite, has_control, safe_integer},
};

const PREVIEW: usize = 240;

/// A fork id the way a call may name it: nothing, a good id, or `Err` for a bad one.
fn fork_of(value: Option<&Value>) -> std::result::Result<Option<String>, ()> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if !text.is_empty() && js::len(text) <= 256 && !has_control(text) => Ok(Some(text.clone())),
        Some(_) => Err(()),
    }
}

/// `JSON.stringify([fork ?? null, index])`: what a pin is told apart by.
fn identity(index: i64, fork: Option<&str>) -> String {
    js::stringify(&Value::Array(vec![fork.map_or(Value::Null, Value::from), Value::from(index)]))
}

fn pin_identity(pin: &Value) -> String {
    identity(pin.whole("index").unwrap_or(0), pin.text("fork"))
}

fn first_filled<'a>(values: impl IntoIterator<Item = &'a Value>) -> Option<&'a str> {
    values.into_iter().filter_map(Value::as_str).find(|text| !js::trim(text).is_empty())
}

/// The words a pin shows for a message: its text, else an attachment's name, else a card's title.
pub fn preview_of(message: &Value) -> String {
    let cut = |text: &str| js::head(js::trim(text), PREVIEW).to_owned();
    if let Some(text) = first_filled([message.at("text"), message.at("content")]) {
        return cut(text);
    }
    let named = message.list("attachments").iter().find_map(|file| file.text("name").filter(|name| !js::trim(name).is_empty()));
    if let Some(name) = named {
        return cut(name);
    }
    let titles =
        [message.at("actionCard").at("title"), message.at("card").at("title")].into_iter().chain(message.list("cards").iter().map(|item| item.at("title")));
    cut(first_filled(titles).unwrap_or("Message"))
}

/// The message at `index` of a chat's active conversation, or of a saved fork of a Main chat.
fn source_message(chat: &Chat, index: usize, fork: Option<&str>) -> Option<Value> {
    let from_chat = || chat.messages.get(index).map(|message| Value::Object(message.to_map()));
    if !chat.is_main() {
        return if fork.is_none() { from_chat() } else { None };
    }
    let active = chat.extra.text("activeFork").filter(|id| !id.is_empty());
    let id = fork.or(active);
    let Some(id) = id else { return if fork.is_none() && active.is_none() { from_chat() } else { None } };
    let known = Some(id) == chat.extra.text("activeFork") || chat.extra.list("forks").iter().any(|one| one.text("id") == Some(id));
    if !known {
        return None;
    }
    if Some(id) == chat.extra.text("activeFork") {
        return from_chat();
    }
    let saved = chat.extra.at("savedForks").at(id).as_object()?;
    match saved.get("messages") {
        Some(Value::Array(messages)) => messages.get(index).cloned(),
        Some(_) => None,
        None => from_chat(),
    }
}

fn knows_fork(chat: &Chat, fork: Option<&str>) -> bool {
    let Some(fork) = fork else { return true };
    chat.is_main() && (Some(fork) == chat.extra.text("activeFork") || chat.extra.list("forks").iter().any(|one| one.text("id") == Some(fork)))
}

/// Strict equality of a message's time and a time a call gave.
fn same_time(message: &Value, given: &Value) -> bool {
    match (message.get("time"), given.as_f64()) {
        (Some(time), Some(given)) => time.as_f64() == Some(given),
        _ => false,
    }
}

/// Pins on messages, of every person.
pub struct Pins {
    ws: Arc<Workspace>,
    link: Arc<dyn Link>,
    /// Held from reading a person's pins to keeping them, so that two devices at once lose nothing.
    changing: Mutex<()>,
}

impl Pins {
    pub fn new(ws: &Arc<Workspace>, link: Arc<dyn Link>) -> Self {
        Self { ws: ws.clone(), link, changing: Mutex::new(()) }
    }

    /// A person's pins in a chat.
    pub fn held(&self, person: &str, chat_id: &str) -> Vec<Value> {
        message_pins_of(&self.link.team(&self.ws), person, chat_id)
    }

    fn save(&self, person: &str, chat_id: &str, pins: Vec<Value>) -> Result<()> {
        self.link.change_view(&self.ws, person, &mut |view| {
            let mut pinned: Map = view.get("messagePins").and_then(Value::as_object).cloned().unwrap_or_default();
            if pins.is_empty() {
                pinned.shift_remove(chat_id);
            } else {
                pinned.insert(chat_id.to_owned(), Value::Array(pins.clone()));
            }
            if pinned.is_empty() {
                view.shift_remove("messagePins");
            } else {
                view.insert("messagePins".into(), Value::Object(pinned));
            }
        })
    }

    /// Adds or removes one message pin. Removal uses only the saved fork/index identity.
    pub fn set(
        &self,
        person: &str,
        chat_id: Option<&Value>,
        index: Option<&Value>,
        pinned: Option<&Value>,
        time: Option<&Value>,
        fork: Option<&Value>,
    ) -> Result<Value> {
        let _changing = self.changing.lock();
        let team = self.link.team(&self.ws);
        let state = self.ws.read();
        let chat = chat_id.and_then(Value::as_str).and_then(|id| state.chat(id));
        let chat = match chat {
            Some(chat) if in_chat(&team, &chat_card(chat), person) => chat,
            _ => return Err(failure("This chat no longer exists.")),
        };
        let Some(index) = index.and_then(safe_integer).filter(|index| *index >= 0) else { return Err(failure("That message is no longer available.")) };
        let Some(pinned) = pinned.and_then(Value::as_bool) else { return Err(failure("Choose whether to pin the message.")) };
        let Ok(checked) = fork_of(fork) else { return Err(failure("That fork is no longer available.")) };
        let active_fork = chat.extra.text("activeFork").filter(|id| !id.is_empty());
        let actual = checked.or_else(|| if chat.is_main() { active_fork.map(str::to_owned) } else { None });
        let id = chat.id.clone();
        let held = self.held(person, &id);
        let key = identity(index, actual.as_deref());
        let existing = held.iter().find(|pin| pin_identity(pin) == key).cloned();
        let time = time.filter(|time| !time.is_null());
        if !pinned {
            let Some(existing) = existing else { return Ok(Value::Null) };
            if let Some(time) = time
                && (finite(time).is_none() || existing.at("time").as_f64() != time.as_f64())
            {
                return Ok(Value::Null);
            }
            let kept = held.into_iter().filter(|pin| pin_identity(pin) != key).collect();
            drop(state);
            self.save(person, &id, kept)?;
            return Ok(Value::Null);
        }
        if !knows_fork(chat, actual.as_deref()) {
            return Err(failure("That fork is no longer available."));
        }
        let Some(message) = source_message(chat, usize::try_from(index).unwrap_or(usize::MAX), actual.as_deref()) else {
            return Err(failure("That message is no longer available."));
        };
        if let Some(time) = time
            && (finite(time).is_none() || !same_time(&message, time))
        {
            return Err(failure("The message changed. Choose it again."));
        }
        let mut pin = Map::new();
        pin.insert("index".into(), Value::from(index));
        pin.insert("preview".into(), preview_of(&message).into());
        if finite(message.at("time")).is_some() {
            pin.insert("time".into(), message.at("time").clone());
        }
        if let Some(fork) = &actual {
            pin.insert("fork".into(), fork.clone().into());
        }
        pin.insert("pinnedAt".into(), Value::from(now_ms()));
        if existing
            .as_ref()
            .is_some_and(|existing| existing.at("time").as_f64() == pin.get("time").and_then(Value::as_f64) && existing.has("time") == pin.contains_key("time"))
        {
            return Ok(Value::Null);
        }
        let mut next: Vec<Value> = held.into_iter().filter(|one| pin_identity(one) != key).collect();
        next.push(Value::Object(pin));
        drop(state);
        self.save(person, &id, next)?;
        Ok(Value::Null)
    }
}

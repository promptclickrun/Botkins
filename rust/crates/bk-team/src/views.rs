//! A person's own view of what the team shares: their bots, chats, sections and pins, and who is in a chat.
//!
//! Follows mobile/link-host/team.mjs ("team-people-v1", "chat-sections-v1"). A view is kept in the
//! team by person, never in the workspace, so one person's view is never another's.

use bk_base::{Map, Value, json::whole};

use crate::dynamic::{D, put_defined, spread};

/// The owner as a person in a chat, beside the members' ids.
pub const OWNER: &str = "owner";

/// The person a principal is: "owner", or a member's id.
pub fn person_of(principal: &Value) -> String {
    let principal = D::of(principal);
    if principal.g("kind").is_str("member") {
        principal.g("memberId").str().map_or_else(|| crate::dynamic::string_of(principal.g("memberId")), str::to_owned)
    } else {
        OWNER.to_owned()
    }
}

/// The most people a chat holds, its creator included.
pub const MAX_CHAT_PEOPLE: usize = 20;

/// A chat's people: who started it, and who was invited.
#[derive(Clone, Debug, PartialEq)]
pub struct ChatPeople {
    /// Id of the person who made it.
    pub created_by: Value,
    /// People who are invited.
    pub invited: Vec<Value>,
}

/// A chat's people ("team-people-v1"), kept in the team by chat id.
pub fn chat_people(team: &Value, chat: &Value) -> ChatPeople {
    chat_people_d(D::of(team), D::of(chat))
}

pub(crate) fn chat_people_d(team: D, chat: D) -> ChatPeople {
    if chat.g("hostDispatch").truthy() {
        return ChatPeople { created_by: OWNER.into(), invited: Vec::new() };
    }
    let invited = if chat.truthy() && !chat.g("main").truthy() { team.g("chats").by(chat.g("id")) } else { D::undefined() };
    let created_by = if chat.g("createdBy").truthy() { chat.g("createdBy").0.cloned().unwrap_or(Value::Null) } else { OWNER.into() };
    ChatPeople { created_by, invited: invited.arr().map(<[Value]>::to_vec).unwrap_or_default() }
}

/// Whether a person is in a chat: they started it, or were invited.
pub fn in_chat(team: &Value, chat: &Value, person: &str) -> bool {
    in_chat_d(D::of(team), D::of(chat), person)
}

pub(crate) fn in_chat_d(team: D, chat: D, person: &str) -> bool {
    if !chat.truthy() {
        return false;
    }
    let people = chat_people_d(team, chat);
    let person = Value::from(person);
    people.created_by == person || people.invited.contains(&person)
}

/// A member's own view: the bots they hid or pinned and their order, and their flags on chats.
/// `seen` is the chat's time when the member last marked it read.
pub fn view_of(team: &Value, member_id: &str) -> Value {
    let view = D::of(team).g("views").by(D::of(&Value::from(member_id)));
    let mut out = Map::new();
    out.insert("bots".into(), view.g("bots").0.filter(|value| !value.is_null()).cloned().unwrap_or_else(|| Value::Object(Map::new())));
    out.insert("order".into(), Value::Array(view.g("order").list().to_vec()));
    out.insert("chats".into(), view.g("chats").0.filter(|value| !value.is_null()).cloned().unwrap_or_else(|| Value::Object(Map::new())));
    for key in ["spaces", "chatSections", "messagePins"] {
        if view.g(key).truthy() {
            put_defined(&mut out, key, view.g(key));
        }
    }
    if view.g("showRoutineChats").0.is_some_and(Value::is_boolean) {
        put_defined(&mut out, "showRoutineChats", view.g("showRoutineChats"));
    }
    if view.g("chatDisplay").truthy() && view.g("chatDisplay").object_like() {
        put_defined(&mut out, "chatDisplay", view.g("chatDisplay"));
    }
    for key in ["carouselOrder", "chatChipOrder", "taskFilters"] {
        if view.g(key).arr().is_some() {
            put_defined(&mut out, key, view.g(key));
        }
    }
    Value::Object(out)
}

/// The most sections a person has, and the longest a section's name.
pub const CHAT_SECTION_LIMITS: (usize, usize) = (30, 40);

/// A person's own sections for their chats, with nothing missing: `list` in their order, and `of`,
/// chat id → section id, without anything that names a section they no longer have.
pub fn chat_sections_of(team: &Value, person: &str) -> (Vec<Value>, Map) {
    let held = D::of(team).g("views").by(D::of(&Value::from(person))).g("chatSections");
    let mut known: Vec<Value> = Vec::new();
    let list: Vec<Value> = held
        .g("list")
        .list()
        .iter()
        .filter(|section| D::of(section).g("id").str().is_some() && D::of(section).g("name").str().is_some())
        .map(|section| {
            let section = D::of(section);
            let mut out = Map::new();
            put_defined(&mut out, "id", section.g("id"));
            put_defined(&mut out, "name", section.g("name"));
            if section.g("filters").truthy() {
                put_defined(&mut out, "filters", section.g("filters"));
            }
            known.push(section.g("id").0.cloned().unwrap_or(Value::Null));
            Value::Object(out)
        })
        .collect();
    let of = if held.g("of").truthy() && held.g("of").object_like() { held.g("of") } else { D::undefined() };
    let of: Map = of.entries().into_iter().filter(|(_, id)| known.contains(id)).map(|(chat, id)| (chat.clone(), id.clone())).collect();
    (list, of)
}

/// A person's chats with the section each is in: theirs, never another person's.
pub fn with_chat_sections(chats: &[Value], of: &Map, matches: Option<&Value>) -> Vec<Value> {
    chats
        .iter()
        .map(|chat| {
            let mut out = crate::dynamic::spread_without(D::of(chat), &["sectionId", "matchedSectionIds"]);
            let id = D::of(chat).g("id");
            if let Some(section) = of.get(&crate::dynamic::property(id)) {
                out.insert("sectionId".into(), section.clone());
            }
            let found = D(matches).by(id);
            if found.truthy() {
                put_defined(&mut out, "matchedSectionIds", found);
            }
            Value::Object(out)
        })
        .collect()
}

/// A person's saved pins, with malformed or duplicate entries omitted. Pins survive a message being deleted.
pub fn message_pins_of(team: &Value, person: &str, chat_id: &str) -> Vec<Value> {
    let held = D::of(team).g("views").by(D::of(&Value::from(person))).g("messagePins").by(D::of(&Value::from(chat_id)));
    let Some(pins) = held.arr() else {
        return Vec::new();
    };
    let mut seen: Vec<(Option<String>, i64)> = Vec::new();
    let mut out = Vec::new();
    for pin in pins {
        let pin = D::of(pin);
        let Some(index) = pin.g("index").0.and_then(whole).filter(|index| (0..=9_007_199_254_740_991).contains(index)) else {
            continue;
        };
        if pin.obj().is_none() || pin.g("preview").str().is_none() || !pin.g("pinnedAt").0.is_some_and(is_finite_number) {
            continue;
        }
        let fork = pin.g("fork").str().filter(|fork| !fork.is_empty());
        let key = (fork.map(str::to_owned), index);
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        let mut entry = Map::new();
        put_defined(&mut entry, "index", pin.g("index"));
        put_defined(&mut entry, "preview", pin.g("preview"));
        if pin.g("time").0.is_some_and(is_finite_number) {
            put_defined(&mut entry, "time", pin.g("time"));
        }
        if let Some(fork) = fork {
            entry.insert("fork".into(), fork.into());
        }
        put_defined(&mut entry, "pinnedAt", pin.g("pinnedAt"));
        out.push(Value::Object(entry));
    }
    out
}

/// `Number.isFinite(value)`.
pub(crate) fn is_finite_number(value: &Value) -> bool {
    value.as_f64().is_some_and(f64::is_finite)
}

/// All of a person's pins, by chat.
pub fn message_pins_map_of(team: &Value, person: &str) -> Map {
    let held = D::of(team).g("views").by(D::of(&Value::from(person))).g("messagePins");
    held.entries().into_iter().map(|(chat, _)| (chat.clone(), Value::Array(message_pins_of(team, person, chat)))).collect()
}

/// Adds the caller's pins to each accessible chat summary; an empty list is intentional for capable hosts.
pub fn with_message_pins(chats: &[Value], by_chat: &Map) -> Vec<Value> {
    chats
        .iter()
        .map(|chat| {
            let mut out = crate::dynamic::spread_without(D::of(chat), &["messagePins"]);
            let pins = by_chat.get(&crate::dynamic::property(D::of(chat).g("id"))).filter(|pins| pins.is_array());
            out.insert("messagePins".into(), pins.cloned().unwrap_or_else(|| Value::Array(Vec::new())));
            Value::Object(out)
        })
        .collect()
}

fn flag(value: D) -> Option<bool> {
    if value.is_true() {
        Some(true)
    } else if value.is_false() {
        Some(false)
    } else {
        None
    }
}

/// A member's view after `setBotFlags(id, flags)`: only `hidden` and `pinned` are theirs.
pub fn with_bot_flags(view: &Value, bot_id: &str, flags: Option<&Value>) -> Value {
    let view = D::of(view);
    let mut held = spread(view.g("bots").by(D::of(&Value::from(bot_id))));
    for name in ["hidden", "pinned"] {
        match flag(D(flags).g(name)) {
            Some(true) => {
                held.insert(name.to_owned(), true.into());
            }
            Some(false) => {
                held.shift_remove(name);
            }
            None => {}
        }
    }
    let mut bots = spread(view.g("bots"));
    if held.is_empty() {
        bots.shift_remove(bot_id);
    } else {
        bots.insert(bot_id.to_owned(), Value::Object(held));
    }
    let mut out = spread(view);
    out.insert("bots".into(), Value::Object(bots));
    Value::Object(out)
}

/// A member's view after `setChatFlags(id, flags)`. `time` is the chat's time now.
pub fn with_chat_flags(view: &Value, chat_id: &str, flags: Option<&Value>, time: Option<f64>) -> Value {
    let view = D::of(view);
    let mut held = spread(view.g("chats").by(D::of(&Value::from(chat_id))));
    for name in ["pinned", "archived"] {
        match flag(D(flags).g(name)) {
            Some(true) => {
                held.insert(name.to_owned(), true.into());
            }
            Some(false) => {
                held.shift_remove(name);
            }
            None => {}
        }
    }
    match flag(D(flags).g("unread")) {
        Some(true) => {
            held.insert("unread".into(), true.into());
        }
        Some(false) => {
            held.shift_remove("unread");
            held.insert("seen".into(), bk_base::json::number(time.filter(|time| time.is_finite()).unwrap_or(0.0)));
        }
        None => {}
    }
    // How far this member has seen the chat's updates, theirs like the other flags.
    if let Some(at) = D(flags).g("updatesSeenAt").0.and_then(Value::as_f64).filter(|at| at.is_finite() && *at >= 0.0) {
        let before = held.get("updatesSeenAt").and_then(Value::as_f64).unwrap_or(0.0);
        held.insert("updatesSeenAt".into(), bk_base::json::number(at.max(before)));
    }
    let mut chats = spread(view.g("chats"));
    chats.insert(chat_id.to_owned(), Value::Object(held));
    let mut out = spread(view);
    out.insert("chats".into(), Value::Object(chats));
    Value::Object(out)
}

/// The flags of `setBotFlags` that are not a person's view: a member needs "manage" for them, and a section is never theirs.
pub fn shared_bot_flags(flags: Option<&Value>) -> Map {
    crate::dynamic::spread_without(D(flags), &["hidden", "pinned", "sectionId"])
}

/// A person's own picture, if they set one.
pub fn avatar_of(team: &Value, id: &str) -> Option<String> {
    avatar_d(D::of(team), D::of(&Value::from(id)))
}

pub(crate) fn avatar_d(team: D, id: D) -> Option<String> {
    team.g("avatars").by(id).str().filter(|avatar| !avatar.is_empty()).map(str::to_owned)
}

fn person_entry(team: D, id: &str, name: Value) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), id.into());
    out.insert("name".into(), name);
    if let Some(avatar) = avatar_d(team, D::of(&Value::from(id))) {
        out.insert("avatar".into(), avatar.into());
    }
    Value::Object(out)
}

/// Everyone a chat can be shared with: the owner and each member, by id and name, with each one's own picture.
pub fn team_people(team: &Value, owner_name: Option<&Value>) -> Vec<Value> {
    let team = D::of(team);
    let owner_name = owner_name.filter(|name| bk_base::json::truthy(name)).cloned().unwrap_or_else(|| "Owner".into());
    let mut out = vec![person_entry(team, OWNER, owner_name)];
    for member in team.g("members").list() {
        let member = D::of(member);
        let id = member.g("id");
        let name = member.g("name").0.cloned();
        let mut entry = Map::new();
        put_defined(&mut entry, "id", id);
        if let Some(name) = name {
            entry.insert("name".into(), name);
        }
        if let Some(avatar) = avatar_d(team, id) {
            entry.insert("avatar".into(), avatar.into());
        }
        out.push(Value::Object(entry));
    }
    out
}

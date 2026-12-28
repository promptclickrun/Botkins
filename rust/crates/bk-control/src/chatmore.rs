//! Chats: what the Chats page of the window does to a chat, and the sections of that page; and the workers of a turn (`control-chats.mjs`).
//!
//! A chat is named by its id, or by its title: exactly, or by the start of it when only one chat starts so. Talking in a chat is
//! `chat.*` (`chat.rs`); the calls here keep the chat, they do not talk.
//!
//! While another computer is focused, or the unified view is on, a chat can be one of another computer: what is done to
//! it goes to that computer ([`Remote`]). What can't be done there is refused in a sentence.

use std::{
    slice,
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{Json, JsonMut, Map, Result, Value, js, json};
use bk_core::rules;
use bk_fleet::{parse_scoped_id, rescope_result, scope_id};
use bk_projects::channel_work;
use bk_state::Docs;

use crate::{
    api::{Api, Req, bad, coded, text, truth, typed, view, when},
    lookup::bot,
    remote::{Entry, Remote, assert_reachable, chat_count, chat_working},
};

const MODES: [&str; 3] = ["default", "plan", "yolo"];
const FLAGS: [&str; 3] = ["pinned", "archived", "unread"];
const SECTIONS: &str = "link.chats.";
const WORKING: &str = "This chat is working. Wait for it to finish, or stop it, before you send a turn again.";

/// A short form of a title for a sentence that says which chats match.
fn brief(value: &Value) -> String {
    let words = if value.is_null() { String::new() } else { js::string(value) };
    js::stringify(&json!(js::head(&words, 50)))
}

/// One of a list by its id, or by its name exactly, or by the start of its name when only one has it.
fn pick(list: &[Value], reference: &Value, what: &str, see: Option<&str>, name: &dyn Fn(&Value) -> Value) -> Result<Value> {
    let wanted = text(reference, 300, &format!("a {what}'s name or id"))?;
    if let Some(found) = list.iter().find(|entry| entry.text("id") == Some(wanted.as_str())) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named = |entry: &Value| {
        let value = name(entry);
        if value.is_null() { String::new() } else { js::string(&value).to_lowercase() }
    };
    let exact: Vec<&Value> = list.iter().filter(|entry| named(entry) == lower).collect();
    let found = if exact.is_empty() { list.iter().filter(|entry| named(entry).starts_with(&lower)).collect() } else { exact };
    let see_text = see.map(|see| format!(" (see `{see}`)")).unwrap_or_default();
    if found.len() > 1 {
        let shown: Vec<String> = found.iter().take(5).map(|entry| format!("{} ({})", brief(&name(entry)), js::string(entry.at("id")))).collect();
        let more = if found.len() > 5 { format!(" and {} more", found.len() - 5) } else { String::new() };
        return Err(coded("AMBIGUOUS", format!("More than one {what} matches {}: {}{more}. Use its id{see_text}.", brief(&json!(wanted)), shown.join(", "))));
    }
    match found.first() {
        Some(entry) => Ok((*entry).clone()),
        None => {
            let see = see.map(|see| format!(" See `{see}`.")).unwrap_or_default();
            Err(coded("NOT_FOUND", format!("There is no {what} called {}.{see}", brief(&json!(wanted)))))
        }
    }
}

/// A chat as the workspace keeps it, without its messages in the JSON.
fn chats(req: &Req) -> Vec<(Value, usize)> {
    req.ws.read().chats().iter().map(|chat| (serde_json::to_value(chat).unwrap_or(Value::Null), chat.messages.len())).collect()
}

fn jsons(req: &Req) -> Vec<Value> {
    chats(req).into_iter().map(|(chat, _)| chat).collect()
}

/// A chat by its id (a scratch space too), or by its title.
pub(crate) fn chat(req: &Req, reference: &Value) -> Result<Value> {
    let wanted = reference.as_str().map(js::trim).unwrap_or("");
    let all = jsons(req);
    if let Some(found) = all.iter().find(|entry| entry.text("id") == Some(wanted)) {
        return Ok(found.clone());
    }
    let titled: Vec<Value> = all.into_iter().filter(|entry| !truth(entry.at("temporary"))).collect();
    pick(&titled, reference, "chat", Some("botkins chats list"), &title_of)
}

fn title_of(chat: &Value) -> Value {
    chat.at("title").clone()
}

/// This computer's chat with exactly this id.
fn own(req: &Req, id: &str) -> Option<Value> {
    req.ws.read().chat(id).map(|chat| serde_json::to_value(chat).unwrap_or(Value::Null))
}

/// A chat of another computer that a call names.
pub(crate) struct There {
    pub entry: Entry,
    pub chat: Value,
    /// Its id on that computer.
    pub raw: String,
    /// Its id as the command line gives it back.
    pub id: String,
}

impl There {
    fn found(entry: Entry, chat: Value) -> Found {
        let raw = chat.text("id").unwrap_or_default().to_owned();
        let id = if entry.scoped { scope_id(entry.id(), &raw) } else { raw.clone() };
        Found::There(Box::new(Self { entry, chat, raw, id }))
    }
}

/// The chat a call names: this computer's, or another's.
pub(crate) enum Found {
    Here(Value),
    There(Box<There>),
}

/// The chat a call names, on this computer or on another (`resolveChat`).
pub(crate) async fn resolve(req: &Req, remote: &Remote<'_>, reference: &Value) -> Result<Found> {
    let wanted = reference.as_str().map(js::trim).unwrap_or("");
    let parsed = parse_scoped_id(wanted);
    if let Some(focused) = remote.focused() {
        // This computer's own chat, by its exact id, stays here: a routine's own chat.
        if parsed.is_none()
            && let Some(found) = own(req, wanted)
        {
            return Ok(Found::Here(found));
        }
        if parsed.as_ref().is_some_and(|parsed| focused.text("id") != Some(parsed.host_id.as_str())) {
            remote.refuse_inactive(&json!(wanted), "chat")?;
        }
        let entry = remote.ready().await?;
        let lookup = parsed.map_or_else(|| reference.clone(), |parsed| json!(parsed.raw_id));
        let chat = match entry.chat(lookup.as_str().map(js::trim).unwrap_or("")) {
            Some(chat) => chat.clone(),
            None => {
                let titled: Vec<Value> = entry.chats().iter().filter(|chat| !chat.truthy("temporary")).cloned().collect();
                pick(&titled, &lookup, "chat", Some("botkins chats list"), &title_of)?
            }
        };
        return Ok(There::found(entry, chat));
    }
    if remote.unified() {
        if let Some(parsed) = parsed {
            let unknown = || coded("NOT_FOUND", format!("There is no chat called {}. See `botkins chats list`.", brief(&json!(wanted))));
            let Some(entry) = remote.entry(&parsed.host_id) else {
                remote.refuse_excluded(&parsed.host_id)?;
                return Err(unknown());
            };
            assert_reachable(&entry.host, false)?;
            let chat = entry.chat(&parsed.raw_id).cloned().ok_or_else(unknown)?;
            return Ok(There::found(entry, chat));
        }
        if let Some(found) = own(req, wanted) {
            return Ok(Found::Here(found));
        }
        // By title, among the chats of every computer: `at` says which one was chosen.
        let entries = remote.entries();
        let mut held: Vec<(Option<usize>, Value)> = jsons(req).into_iter().filter(|chat| !truth(chat.at("temporary"))).map(|chat| (None, chat)).collect();
        for (number, entry) in entries.iter().enumerate() {
            held.extend(entry.chats().iter().filter(|chat| !chat.truthy("temporary")).map(|chat| (Some(number), chat.clone())));
        }
        let candidates: Vec<Value> = held
            .iter()
            .enumerate()
            .map(|(at, (computer, chat))| {
                let id = computer.map_or_else(|| chat.at("id").clone(), |number| entries[number].scope(chat.at("id")));
                json!({"id": id, "title": chat.at("title"), "at": at})
            })
            .collect();
        let chosen = pick(&candidates, reference, "chat", Some("botkins chats list"), &title_of)?;
        let (computer, chat) = held.swap_remove(chosen.at("at").as_u64().unwrap_or_default() as usize);
        return Ok(match computer.and_then(|number| entries.into_iter().nth(number)) {
            Some(entry) => There::found(entry, chat),
            None => Found::Here(chat),
        });
    }
    remote.refuse_inactive(reference, "chat")?;
    chat(req, reference).map(Found::Here)
}

/// A call that can't be made on another computer.
fn not_there(what: &str, host: &str) -> bk_base::Error {
    coded("UNSUPPORTED", format!("{what} on {host} isn't supported from this terminal yet."))
}

/// Refuses a call that does not reach the computer this terminal is focused on.
fn refuse_focused(remote: &Remote<'_>, what: &str) -> Result<()> {
    match remote.focused() {
        Some(focused) => Err(not_there(what, &js::string(focused.at("name")))),
        None => Ok(()),
    }
}

/// A chat of another computer as the command line shows it (`remoteView`).
fn there_view(entry: &Entry, chat: &Value) -> Value {
    let id = chat.text("id").unwrap_or_default();
    let members = chat.at("botIds").as_array().filter(|list| chat.truthy("topicChannel") || list.len() >= 2);
    let main = chat.truthy("main");
    let held_sections = entry.snapshot.at("chatSections").as_array();
    let section = chat.at("sectionId");
    let project = entry.snapshot.list("projects").iter().find(|project| project.at("id") == chat.at("projectId"));
    let scoped = |value: &Value| if truth(value) { entry.scope(value) } else { Value::Null };
    view([
        ("id", Some(entry.scope(chat.at("id")))),
        ("title", chat.get("title").cloned()),
        ("main", main.then(|| json!(true))),
        ("activeFork", chat.get("activeFork").filter(|_| main).cloned()),
        ("forks", chat.get("forks").filter(|_| main).cloned()),
        ("botId", chat.get("botId").map(|bot| entry.scope(bot))),
        ("bot", Some(entry.bot_name(chat.at("botId")))),
        ("group", members.map(|_| json!(true))),
        ("bots", members.map(|members| members.iter().map(|bot| entry.bot_name(bot)).collect())),
        ("topicChannel", chat.get("topicChannel").filter(|topic| truth(topic)).cloned()),
        ("messages", Some(json!(chat_count(chat)))),
        ("working", Some(json!(chat_working(&entry.snapshot, id)))),
        ("pinned", Some(json!(chat.yes("pinned")))),
        ("archived", Some(json!(chat.yes("archived")))),
        ("unread", Some(json!(chat.yes("unread")))),
        ("projectId", Some(scoped(chat.at("projectId")))),
        ("folder", (chat.truthy("projectId") && chat.truthy("folder")).then(|| chat.at("folder").clone())),
        ("project", Some(project.map_or(Value::Null, |project| project.at("name").clone()))),
        ("mode", Some(if chat.at("mode").is_null() { json!("default") } else { chat.at("mode").clone() })),
        ("sectionId", held_sections.map(|_| scoped(section))),
        ("section", held_sections.map(|held| held.iter().find(|entry| entry.at("id") == section).map_or(Value::Null, |found| found.at("name").clone()))),
        ("time", Some(when(chat.at("time")))),
        ("hostId", Some(json!(entry.id()))),
        ("hostName", Some(entry.host.at("name").clone())),
    ])
}

/// A chat of another computer after a change to it: as that computer shows it now, with what is known to
/// have changed put over it, as it may not have sent that yet.
fn refreshed(remote: &Remote<'_>, there: &There, patch: &Value) -> Value {
    let latest = remote.entry(there.entry.id());
    let entry = latest.as_ref().unwrap_or(&there.entry);
    let mut chat = entry.chat(&there.raw).unwrap_or(&there.chat).clone();
    if let (Some(chat), Some(patch)) = (chat.as_object_mut(), patch.as_object()) {
        chat.extend(patch.clone());
    }
    there_view(entry, &chat)
}

fn messages_of(req: &Req, id: &str) -> usize {
    req.ws.read().chat(id).map_or(0, |chat| chat.messages.len())
}

/// The owner's sections: `(list, of)`, or nothing when the phone link keeps none.
fn held(req: &Req) -> Option<(Vec<Value>, Map)> {
    let list = req.shown("chatSections")?.as_array()?.clone();
    let of: Map =
        jsons(req).iter().filter(|entry| truth(entry.at("sectionId"))).map(|entry| (js::string(entry.at("id")), entry.at("sectionId").clone())).collect();
    Some((list, of))
}

fn sections(req: &Req) -> Result<(Vec<Value>, Map)> {
    held(req).ok_or_else(|| {
        coded(
            "UNSUPPORTED",
            "The sections are kept by the phone link, and it is not ready on this computer yet (it is still opening, or it is too old). Try again in a moment.",
        )
    })
}

fn section(req: &Req, reference: &Value) -> Result<Value> {
    pick(&sections(req)?.0, reference, "section", Some("botkins chats sections"), &|entry| entry.at("name").clone())
}

/// A local chat as the command line shows it. `of` is the owner's sections, when the call has them.
fn chat_view(req: &Req, entry: &Value, of: Option<&(Vec<Value>, Map)>) -> Value {
    let id = entry.text("id").unwrap_or("");
    let bots = crate::lookup::bots(&req.ws);
    let bot_of = |id: &Value| bots.iter().find(|candidate| candidate.at("id") == id).map_or(Value::Null, |found| found.at("name").clone());
    let members = entry.at("botIds").as_array().filter(|list| entry.truthy("topicChannel") || list.len() >= 2);
    let projects: Vec<Value> = req.ws.read().docs(Docs::Projects).to_vec();
    let section_id = of.and_then(|(_, map)| map.get(id)).cloned().unwrap_or(Value::Null);
    let folder = if truth(entry.at("projectId")) {
        let state = req.ws.read();
        Some(state.chat(id).and_then(|chat| bk_core::rules::folder_for(&state, chat)).map_or(Value::Null, |path| json!(path.to_string_lossy())))
    } else {
        None
    };
    let mut map = Map::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            map.insert(key.to_owned(), value);
        }
    };
    put("id", Some(entry.at("id").clone()));
    put("title", entry.get("title").cloned());
    if truth(entry.at("main")) {
        put("main", Some(json!(true)));
        put("activeFork", entry.get("activeFork").cloned());
        put("forks", entry.get("forks").cloned());
    }
    put("botId", Some(entry.at("botId").clone()));
    put("bot", Some(bot_of(entry.at("botId"))));
    if let Some(members) = members {
        put("group", Some(json!(true)));
        put("bots", Some(Value::Array(members.iter().map(&bot_of).collect())));
    }
    put("topicChannel", entry.get("topicChannel").filter(|topic| truth(topic)).cloned());
    put("messages", Some(json!(messages_of(req, id))));
    put("working", Some(json!(req.ws.active.has(id))));
    for key in FLAGS {
        put(key, Some(json!(entry.at(key) == &json!(true))));
    }
    put("projectId", Some(if entry.at("projectId").is_null() { Value::Null } else { entry.at("projectId").clone() }));
    put("folder", folder);
    put("project", Some(projects.iter().find(|candidate| candidate.at("id") == entry.at("projectId")).map_or(Value::Null, |found| found.at("name").clone())));
    put("mode", Some(if truth(entry.at("mode")) { entry.at("mode").clone() } else { json!("default") }));
    if let Some((list, _)) = of {
        put("sectionId", Some(section_id.clone()));
        put("section", Some(list.iter().find(|candidate| candidate.at("id") == &section_id).map_or(Value::Null, |found| found.at("name").clone())));
    }
    put("time", Some(when(entry.at("time"))));
    Value::Object(map)
}

/// A chat after a change to it: without its section, which only `chats.list` and `chats.get` say.
fn fresh(req: &Req, id: &str) -> Result<Value> {
    Ok(chat_view(req, &chat(req, &json!(id))?, None))
}

/// A chat of this computer, with the computer it is on when `here` gives this one's name (the unified view).
fn here_view(req: &Req, entry: &Value, of: Option<&(Vec<Value>, Map)>, here: Option<&str>) -> Value {
    let mut shown = chat_view(req, entry, of);
    if let (Some(name), Some(map)) = (here, shown.as_object_mut()) {
        map.insert("hostId".into(), json!("local"));
        map.insert("hostName".into(), json!(name));
    }
    shown
}

/// The newest turn of a chat whose message the chat still holds (runs are kept newest first). A run's
/// message is looked for from the end of the chat.
fn latest_turn(req: &Req, id: &str) -> Option<Value> {
    let state = req.ws.read();
    let chat = state.chat(id)?;
    state.runs().iter().find(|run| run.chat_id == id && rules::message_of_run(chat, run).is_some()).map(|run| serde_json::to_value(run).unwrap_or(Value::Null))
}

fn queued(req: &Req, id: &str) -> Vec<Value> {
    req.shown("queued").map(|all| all.at(id).as_array().cloned().unwrap_or_default()).unwrap_or_default()
}

/// A waiting message of a chat, by its id or by its place in the line (1 is the first).
fn waiting_in(list: &[Value], id: &str, reference: &Value) -> Result<Value> {
    let wanted = js::trim(&if reference.is_null() { String::new() } else { js::string(reference) }).to_owned();
    let place = {
        let digits = wanted.chars().all(|c| c.is_ascii_digit()) && !wanted.starts_with('0') && (1..=3).contains(&wanted.len());
        digits.then(|| wanted.parse::<usize>().ok()).flatten().and_then(|place| list.get(place - 1))
    };
    list.iter()
        .find(|entry| entry.text("id") == Some(wanted.as_str()))
        .or(place)
        .cloned()
        .ok_or_else(|| coded("NOT_FOUND", format!("This chat has no waiting message {}. See `botkins chats queue {id}`.", brief(&json!(wanted)))))
}

/// `value.replace(/\\s+/g, " ").slice(0, 120)` of a helper's or command's name.
fn label(value: &Value) -> String {
    let words = if value.is_null() { String::new() } else { js::string(value) };
    let mut out = String::new();
    let mut spaced = false;
    for c in words.chars() {
        if js::is_space(c) {
            if !spaced {
                out.push(' ');
            }
            spaced = true;
        } else {
            out.push(c);
            spaced = false;
        }
    }
    js::head(&out, 120).to_owned()
}

/// What `chats.project` asks for, checked: the project and the mode.
fn aim_of(req: &Req, found: &Value, options: &Value) -> Result<(Option<Value>, String)> {
    if found.truthy("topicChannel") {
        return Err(bad("A topic channel can't move into a project."));
    }
    let plain = if options.is_object() { options.clone() } else { json!({}) };
    let (to, none, mode) = (plain.get("project"), plain.at("none") == &json!(true), plain.get("mode"));
    if to.is_none() && !none && mode.is_none() && options.get("folder").is_none() {
        return Err(bad("Give a project, none, or a mode."));
    }
    if to.is_some() && none {
        return Err(bad("Give a project, or none, not both."));
    }
    if let Some(mode) = mode
        && !mode.as_str().is_some_and(|mode| MODES.contains(&mode))
    {
        return Err(bad(format!("A mode is one of {}.", MODES.join(", "))));
    }
    let projects: Vec<Value> = req.ws.read().docs(Docs::Projects).to_vec();
    let project = if none {
        None
    } else if let Some(to) = to {
        Some(pick(&projects, to, "project", None, &|entry| entry.at("name").clone())?)
    } else {
        projects.iter().find(|entry| entry.at("id") == found.at("projectId")).cloned()
    };
    let mode = match mode {
        Some(mode) => js::string(mode),
        None => {
            let own = match &project {
                Some(project) if project.at("id") != found.at("projectId") => project.at("mode"),
                _ => found.at("mode"),
            };
            if truth(own) { js::string(own) } else { "default".to_owned() }
        }
    };
    Ok((project, mode))
}

static WRITES: AtomicU64 = AtomicU64::new(0);

/// A worker by its id, or the start of it when only one id starts so.
fn worker(req: &Req, reference: &Value) -> Result<Value> {
    let wanted = reference.as_str().map(js::trim).unwrap_or("");
    let list = req.shown("childWork").and_then(|list| list.as_array().cloned()).unwrap_or_default();
    let same: Vec<&Value> = list.iter().filter(|child| child.text("id") == Some(wanted) || child.filled("threadId") == Some(wanted)).collect();
    let matches: Vec<&Value> = if !same.is_empty() {
        same
    } else if !wanted.is_empty() {
        list.iter().filter(|child| child.text("id").is_some_and(|id| id.starts_with(wanted))).collect()
    } else {
        Vec::new()
    };
    if matches.len() == 1 {
        return Ok(matches[0].clone());
    }
    Err(coded(
        "NOT_FOUND",
        if matches.is_empty() {
            "No worker or background command has that id. `botkins workers list` shows them.".to_owned()
        } else {
            format!("More than one worker starts with {}. Give more of its id.", js::stringify(&json!(wanted)))
        },
    ))
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    listing(api);
    keeping(api);
    turns(api);
    section_calls(api);
    worker_calls(api);
}

/// Rows by their time, the newest first; rows of one time keep their places.
fn newest_first(mut rows: Vec<(f64, Value)>) -> Value {
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));
    Value::Array(rows.into_iter().map(|(_, row)| row).collect())
}

fn time_of(chat: &Value) -> f64 {
    chat.number("time").unwrap_or(0.0)
}

fn of_bot(chat: &Value, bot: &Value) -> bool {
    chat.at("botId") == bot || chat.list("botIds").contains(bot)
}

/// The rows of another computer's chats in `chats.list`, of one bot when `only` names it.
fn rows_there<'e>(entry: &'e Entry, only: Option<&'e Value>) -> impl Iterator<Item = (f64, Value)> + 'e {
    entry
        .chats()
        .iter()
        .filter(move |chat| !chat.truthy("temporary") && only.is_none_or(|only| of_bot(chat, only)))
        .map(move |chat| (time_of(chat), there_view(entry, chat)))
}

/// Every chat that is not a scratch space, with its sections. `{ bot }` keeps one bot's chats.
async fn list_chats(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let reference = req.options(0).at("bot");
    let named = truth(reference);
    let parsed = parse_scoped_id(&typed(reference)).filter(|_| named);
    let unknown = || coded("NOT_FOUND", format!("There is no bot called {}. See `botkins bots list`.", js::string(reference)));
    if remote.focused().is_some() {
        let entry = remote.ready().await?;
        let mut only = None;
        if named {
            if parsed.is_some_and(|parsed| parsed.host_id != entry.id()) {
                remote.refuse_inactive(reference, "bot")?;
            }
            let (_, found) = remote.find_bot(reference, slice::from_ref(&entry))?.ok_or_else(unknown)?;
            only = Some(found.at("id").clone());
        }
        return Ok(newest_first(rows_there(&entry, only.as_ref()).collect()));
    }
    let unified = remote.unified();
    let entries = remote.entries();
    let (mut only_here, mut only_there) = (None, None);
    let there = || -> Result<Option<(String, Value)>> {
        Ok(remote.find_bot(reference, &entries)?.map(|(entry, found)| (entry.id().to_owned(), found.at("id").clone())))
    };
    if !unified {
        if named {
            remote.refuse_inactive(reference, "bot")?;
            only_here = Some(bot(&req.ws, reference)?.at("id").clone());
        }
    } else if named && parsed.is_some() {
        only_there = Some(there()?.ok_or_else(unknown)?);
    } else if named {
        match bot(&req.ws, reference) {
            Ok(found) => only_here = Some(found.at("id").clone()),
            Err(error) if error.code() == Some("NOT_FOUND") => only_there = Some(there()?.ok_or(error)?),
            Err(error) => return Err(error),
        }
    }
    let of = held(&req);
    let here = unified.then(|| remote.local_name());
    let mut rows: Vec<(f64, Value)> = match only_there {
        Some(_) => Vec::new(),
        None => jsons(&req)
            .iter()
            .filter(|entry| !truth(entry.at("temporary")))
            .filter(|entry| only_here.as_ref().is_none_or(|only| of_bot(entry, only)))
            .map(|entry| (time_of(entry), here_view(&req, entry, of.as_ref(), here.as_deref())))
            .collect(),
    };
    if !unified {
        return Ok(Value::Array(rows.into_iter().map(|(_, row)| row).collect()));
    }
    if only_here.is_none() {
        for entry in &entries {
            if only_there.as_ref().is_none_or(|(host, _)| host == entry.id()) {
                rows.extend(rows_there(entry, only_there.as_ref().map(|(_, bot)| bot)));
            }
        }
    }
    Ok(newest_first(rows))
}

/// The newest turn of a chat of another computer (a Main chat's: of the fork it is on).
fn run_there(there: &There) -> Option<&Value> {
    there
        .entry
        .snapshot
        .list("runs")
        .iter()
        .find(|run| run.text("chatId") == Some(there.raw.as_str()) && (!there.chat.truthy("main") || run.at("forkId") == there.chat.at("activeFork")))
}

/// A turn as `chats.get` says it.
fn turn_view(id: Value, run: &Value) -> Value {
    view([("id", Some(id)), ("status", Some(run.at("status").clone())), ("time", run.truthy("time").then(|| when(run.at("time"))))])
}

/// One chat, with the turn that `chats.retry` would send again.
async fn get_chat(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let (mut shown, turn) = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            let turn = run_there(&there).map(|run| turn_view(there.entry.scope(run.at("id")), run));
            (there_view(&there.entry, &there.chat), turn)
        }
        Found::Here(found) => {
            let here = remote.unified().then(|| remote.local_name());
            let turn = latest_turn(&req, found.text("id").unwrap_or("")).map(|run| turn_view(run.at("id").clone(), &run));
            (here_view(&req, &found, held(&req).as_ref(), here.as_deref()), turn)
        }
    };
    if let (Some(turn), Some(map)) = (turn, shown.as_object_mut()) {
        map.insert("latestTurn".into(), turn);
    }
    Ok(shown)
}

fn listing(api: &mut Api) {
    api.add("chats.list", list_chats);
    api.add("chats.get", get_chat);
}

/// A channel's name is changed with everything else of it.
fn assert_own_title(found: &Found) -> Result<()> {
    let chat = match found {
        Found::Here(chat) => chat,
        Found::There(there) => &there.chat,
    };
    if chat.truthy("topicChannel") {
        return Err(bad("Change the channel title with `botkins chats channel edit <chat> --title <text>`."));
    }
    Ok(())
}

async fn rename(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    assert_own_title(&found)?;
    let clean = text(req.arg(1), 120, "the chat a title (up to 120 characters)")?;
    match found {
        Found::There(there) => {
            remote.call(there.entry.id(), "renameChat", vec![json!(there.raw), json!(clean)]).await?;
            Ok(refreshed(&remote, &there, &json!({"title": clean})))
        }
        Found::Here(found) => {
            req.handler("renameChat", vec![found.at("id").clone(), json!(clean)]).await?;
            fresh(&req, found.text("id").unwrap_or(""))
        }
    }
}

async fn regenerate_title(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    assert_own_title(&found)?;
    match found {
        Found::There(there) => {
            let title = remote.call(there.entry.id(), "regenerateChatTitle", vec![json!(there.raw)]).await?;
            let patch = if title.as_str().is_some_and(|title| !title.is_empty()) { json!({"title": title}) } else { json!({}) };
            Ok(refreshed(&remote, &there, &patch))
        }
        Found::Here(found) => {
            req.handler("regenerateChatTitle", vec![found.at("id").clone()]).await?;
            fresh(&req, found.text("id").unwrap_or(""))
        }
    }
}

/// Removes the chat with its messages and its runs. It cannot be undone, and a chat that works is refused.
async fn delete(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let (id, title) = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            remote.call(there.entry.id(), "deleteChat", vec![json!(there.raw)]).await?;
            (json!(there.id), there.chat.get("title").cloned())
        }
        Found::Here(found) => {
            req.handler("deleteChat", vec![found.at("id").clone()]).await?;
            (found.at("id").clone(), Some(found.at("title").clone()))
        }
    };
    Ok(view([("removed", Some(id.clone())), ("id", Some(id)), ("title", title)]))
}

/// When a message of a chat of another computer was written: from what it has sent, else asked of it.
async fn message_time(remote: &Remote<'_>, there: &There, index: &Value) -> Result<Value> {
    let Some(at) = index.as_f64().filter(|at| at.fract() == 0.0) else { return Ok(Value::Null) };
    let loaded = there.chat.at("loaded");
    let from = loaded.number("from").unwrap_or(0.0);
    let held = there.chat.list("messages");
    if truth(loaded) && at >= from && at < from + held.len() as f64 {
        return Ok(held[(at - from) as usize].at("time").clone());
    }
    if at < 0.0 {
        return Ok(Value::Null);
    }
    let page = remote.call(there.entry.id(), "link.messages", vec![json!(there.raw), json!(at as u64 + 1), json!(1)]).await?;
    let message = page.list("messages").first().filter(|_| page.number("from") == Some(at));
    Ok(message.map_or(Value::Null, |message| message.at("time").clone()))
}

async fn react(req: Req) -> Result<Value> {
    // What tells the writes of this run of the host apart from another's.
    static SESSION: LazyLock<String> = LazyLock::new(bk_base::uuid);
    let write = format!("{}:{}", *SESSION, WRITES.fetch_add(1, Ordering::Relaxed) + 1);
    let remote = Remote::of(&req)?;
    let (index, emoji) = (req.arg(1), req.arg(2));
    let id = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            let time = message_time(&remote, &there, index).await?;
            let args = vec![json!(there.raw), index.clone(), time, emoji.clone(), json!(write)];
            remote.call(there.entry.id(), "reactToMessage", args).await?;
            there.id
        }
        Found::Here(found) => {
            let id = found.text("id").unwrap_or("").to_owned();
            let time = index
                .as_u64()
                .and_then(|index| usize::try_from(index).ok())
                .and_then(|index| req.ws.read().chat(&id).and_then(|chat| chat.messages.get(index).and_then(|message| message.time)))
                .map_or(Value::Null, |time| json!(time));
            req.handler("reactToMessage", vec![json!(id), index.clone(), time, emoji.clone(), json!(write)]).await?;
            id
        }
    };
    Ok(json!({"id": id, "index": index, "emoji": emoji}))
}

async fn card(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    let (target, action) = (req.arg(1).clone(), req.arg(2).clone());
    let (id, answer) = match found {
        Found::There(there) => {
            let answer = remote.call(there.entry.id(), "chat.cardAction", vec![json!(there.raw), target, action]).await?;
            let answer = if there.entry.scoped { rescope_result("chat.cardAction", there.entry.id(), &answer) } else { answer };
            (json!(there.id), answer)
        }
        Found::Here(found) => {
            let answer = req.handler("chat.cardAction", vec![found.at("id").clone(), target, action]).await?;
            (found.at("id").clone(), answer)
        }
    };
    let mut map = Map::new();
    map.insert("id".into(), id);
    if let Some(more) = answer.as_object() {
        map.extend(more.clone());
    }
    Ok(Value::Object(map))
}

/// The message a fork is made up to: `at`, or the last of `total`.
fn fork_at(at: &Value, total: u64) -> Result<Value> {
    if total == 0 {
        return Err(bad("This chat has no message to fork from."));
    }
    let index = if at.is_null() { json!(total - 1) } else { at.clone() };
    if !index.as_f64().is_some_and(|index| index.fract() == 0.0 && index >= 0.0 && index < total as f64) {
        return Err(bad(format!("Choose a message from 0 to {}.", total - 1)));
    }
    Ok(index)
}

/// A new chat of the same bot with the conversation up to a message (`at`: its place in the chat, 0 is the first; the last without it).
async fn fork(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let (mut shown, from, at) = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            let index = fork_at(req.arg(1), chat_count(&there.chat))?;
            let made = remote.call(there.entry.id(), "forkChat", vec![json!(there.raw), index.clone()]).await?;
            let latest = remote.entry(there.entry.id());
            let entry = latest.as_ref().unwrap_or(&there.entry);
            let shown = match entry.chat(made.as_str().unwrap_or("")) {
                Some(created) => there_view(entry, created),
                None => view([
                    ("id", Some(there.entry.scope(&made))),
                    ("title", there.chat.get("title").cloned()),
                    ("botId", there.chat.get("botId").map(|bot| there.entry.scope(bot))),
                    ("hostId", Some(json!(there.entry.id()))),
                    ("hostName", Some(there.entry.host.at("name").clone())),
                ]),
            };
            (shown, json!(there.id), index)
        }
        Found::Here(found) => {
            let id = found.text("id").unwrap_or("").to_owned();
            let index = fork_at(req.arg(1), messages_of(&req, &id) as u64)?;
            let made = req.handler("forkChat", vec![json!(id), index.clone()]).await?;
            (fresh(&req, made.as_str().unwrap_or(""))?, json!(id), index)
        }
    };
    if let Some(map) = shown.as_object_mut() {
        map.insert("from".into(), from);
        map.insert("at".into(), at);
    }
    Ok(shown)
}

/// `chats.reset` and `chats.switchFork`: another fork of a Main chat.
async fn change_fork(req: Req, how: &'static str) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    let mut change = vec![json!(how)];
    if how == "switch" {
        change.push(req.arg(1).clone());
    }
    match found {
        Found::There(there) => {
            remote.call(there.entry.id(), "changeMainFork", [vec![json!(there.raw)], change].concat()).await?;
            Ok(refreshed(&remote, &there, &json!({})))
        }
        Found::Here(found) => {
            req.handler("changeMainFork", [vec![found.at("id").clone()], change].concat()).await?;
            fresh(&req, found.text("id").unwrap_or(""))
        }
    }
}

/// Starts a turn of the chat's model that summarizes the conversation. It answers when the turn has started.
async fn compact(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let mut shown = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            remote.call(there.entry.id(), "compact", vec![json!(there.raw)]).await?;
            refreshed(&remote, &there, &json!({}))
        }
        Found::Here(found) => {
            req.handler("compact", vec![found.at("id").clone()]).await?;
            fresh(&req, found.text("id").unwrap_or(""))?
        }
    };
    if let Some(map) = shown.as_object_mut() {
        map.insert("started".into(), json!(true));
    }
    Ok(shown)
}

/// `patch` holds the flags to set: pinned, archived, unread, each true or false.
async fn flags(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    let patch = req.arg(1);
    let Some(given) = patch.as_object().filter(|map| !map.is_empty()) else { return Err(bad(format!("Give a flag to set: {}.", FLAGS.join(", ")))) };
    if given.iter().any(|(key, value)| !FLAGS.contains(&key.as_str()) || !value.is_boolean()) {
        return Err(bad(format!("A chat's flags are {}, each true or false.", FLAGS.join(", "))));
    }
    match found {
        Found::There(there) => {
            remote.call(there.entry.id(), "setChatFlags", vec![json!(there.raw), patch.clone()]).await?;
            Ok(refreshed(&remote, &there, patch))
        }
        Found::Here(found) => {
            req.handler("setChatFlags", vec![found.at("id").clone(), patch.clone()]).await?;
            fresh(&req, found.text("id").unwrap_or(""))
        }
    }
}

/// An unread chat that `chats.read --bot` or `--all` marks: not an archived one.
fn unread_there(chat: &Value) -> bool {
    !chat.truthy("archived") && bk_team::routine_chat::is_unread(chat)
}

/// Marks chats of another computer as read; their ids as the command line gives them.
async fn mark_there(remote: &Remote<'_>, entry: &Entry, ids: Vec<Value>) -> Result<Vec<Value>> {
    if !ids.is_empty() {
        remote.call(entry.id(), "markChatsRead", vec![Value::Array(ids.clone())]).await?;
    }
    Ok(ids.iter().map(|id| entry.scope(id)).collect())
}

async fn mark_here(req: &Req, ids: &[Value]) -> Result<()> {
    if !ids.is_empty() {
        req.handler("markChatsRead", vec![Value::Array(ids.to_vec())]).await?;
    }
    Ok(())
}

/// What `chats.read` answers for chats of another computer, or of several: the ids come first there.
fn marked(ids: Vec<Value>) -> Value {
    json!({"ids": ids, "count": ids.len()})
}

/// Marks one or more chats as read in one save: explicit chat refs, `--bot`, or `--all`.
async fn read(req: Req) -> Result<Value> {
    let list: Vec<Value> = req.arg(0).as_array().cloned().unwrap_or_default();
    let options = req.options(1);
    let options = if options.is_object() { options.clone() } else { json!({}) };
    let (bot_ref, all) = (options.get("bot"), options.at("all") == &json!(true));
    if usize::from(!list.is_empty()) + usize::from(bot_ref.is_some()) + usize::from(all) != 1 {
        return Err(bad("Give one or more chats, --bot <bot>, or --all."));
    }
    let remote = Remote::of(&req)?;
    if !list.is_empty() {
        let (mut here, mut ids) = (Vec::new(), Vec::new());
        let mut there_ids: Vec<(Entry, Vec<Value>)> = Vec::new();
        let add = |list: &mut Vec<Value>, id: Value| {
            if !list.contains(&id) {
                list.push(id);
            }
        };
        for reference in &list {
            match resolve(&req, &remote, reference).await? {
                Found::There(there) => {
                    add(&mut ids, json!(there.id));
                    match there_ids.iter_mut().find(|(entry, _)| entry.id() == there.entry.id()) {
                        Some((_, raws)) => add(raws, json!(there.raw)),
                        None => there_ids.push((there.entry, vec![json!(there.raw)])),
                    }
                }
                Found::Here(found) => {
                    add(&mut here, found.at("id").clone());
                    add(&mut ids, found.at("id").clone());
                }
            }
        }
        mark_here(&req, &here).await?;
        for (entry, raws) in there_ids {
            mark_there(&remote, &entry, raws).await?;
        }
        return Ok(marked(ids));
    }
    let unknown = |bot_ref: &Value| coded("NOT_FOUND", format!("There is no bot called {}. See `botkins bots list`.", js::string(bot_ref)));
    let ids_of = |entry: &Entry, keep: &dyn Fn(&Value) -> bool| -> Vec<Value> {
        entry.chats().iter().filter(|chat| unread_there(chat) && keep(chat)).map(|chat| chat.at("id").clone()).collect()
    };
    if remote.focused().is_some() {
        let entry = remote.ready().await?;
        let mut only = None;
        if let Some(bot_ref) = bot_ref {
            if parse_scoped_id(&typed(bot_ref)).is_some_and(|parsed| parsed.host_id != entry.id()) {
                remote.refuse_inactive(bot_ref, "bot")?;
            }
            let (_, found) = remote.find_bot(bot_ref, slice::from_ref(&entry))?.ok_or_else(|| unknown(bot_ref))?;
            only = Some(found.at("id").clone());
        }
        let ids = ids_of(&entry, &|chat| !chat.truthy("panelId") && only.as_ref().is_none_or(|only| chat.at("botId") == only));
        mark_there(&remote, &entry, ids.clone()).await?;
        return Ok(marked(ids));
    }
    // This computer's unread chats, of one bot when named.
    let unread_here = |who: Option<&Value>| -> Vec<Value> {
        let state = req.ws.read();
        state
            .chats()
            .iter()
            .filter(|entry| entry.archived != Some(true) && bk_core::people::is_unread(entry))
            .filter(|entry| who.is_none_or(|who| entry.panel_id.is_none() && json!(entry.bot_id) == *who))
            .map(|entry| json!(entry.id))
            .collect()
    };
    let ids = match bot_ref {
        Some(bot_ref) if remote.unified() => {
            let entries = remote.entries();
            let named = if parse_scoped_id(&typed(bot_ref)).is_some() {
                Err(remote.find_bot(bot_ref, &entries)?.ok_or_else(|| unknown(bot_ref))?)
            } else {
                match bot(&req.ws, bot_ref) {
                    Ok(found) => Ok(unread_here(Some(found.at("id")))),
                    Err(error) if error.code() == Some("NOT_FOUND") => Err(remote.find_bot(bot_ref, &entries)?.ok_or(error)?),
                    Err(error) => return Err(error),
                }
            };
            match named {
                Ok(ids) => ids,
                Err((entry, found)) => {
                    let ids = ids_of(entry, &|chat| !chat.truthy("panelId") && chat.at("botId") == found.at("id"));
                    return Ok(marked(mark_there(&remote, entry, ids).await?));
                }
            }
        }
        Some(bot_ref) => {
            remote.refuse_inactive(bot_ref, "bot")?;
            unread_here(Some(bot(&req.ws, bot_ref)?.at("id")))
        }
        None => {
            let mut ids = unread_here(None);
            if remote.unified() {
                mark_here(&req, &ids).await?;
                for entry in &remote.entries() {
                    ids.extend(mark_there(&remote, entry, ids_of(entry, &|_| true)).await?);
                }
                return Ok(marked(ids));
            }
            ids
        }
    };
    mark_here(&req, &ids).await?;
    Ok(json!({"count": ids.len(), "ids": ids}))
}

/// The chat of this computer that `chats.project` and `chats.projectLook` are about.
async fn own_project_chat(req: &Req) -> Result<Value> {
    let remote = Remote::of(req)?;
    match resolve(req, &remote, req.arg(0)).await? {
        Found::There(there) => Err(not_there("Changing a chat's project", &there.entry.name())),
        Found::Here(found) => Ok(found),
    }
}

async fn project_look(req: Req) -> Result<Value> {
    let found = own_project_chat(&req).await?;
    let options = req.arg(1);
    let (project, mode) = aim_of(&req, &found, options)?;
    let folder = if truth(options.at("folder")) {
        options.at("folder").clone()
    } else {
        let own = if project.as_ref().map(|project| project.at("id")) == Some(found.at("projectId")) && truth(found.at("folder")) {
            found.at("folder").clone()
        } else {
            Value::Null
        };
        if truth(&own) { own } else { project.as_ref().map_or(Value::Null, |project| project.at("folder").clone()) }
    };
    let folder = if folder.is_null() || folder.is_boolean() { Value::Null } else { folder };
    Ok(json!({
        "id": found.at("id"), "title": found.at("title"),
        "projectId": project.as_ref().map_or(Value::Null, |project| project.at("id").clone()),
        "project": project.as_ref().map_or(Value::Null, |project| project.at("name").clone()),
        "folder": folder, "mode": mode
    }))
}

/// The project of a chat and the way it works there. Yolo needs `agreed: true`.
async fn project(req: Req) -> Result<Value> {
    let found = own_project_chat(&req).await?;
    let options = req.arg(1);
    let (project, mode) = aim_of(&req, &found, options)?;
    if mode == "yolo" && options.at("agreed") != &json!(true) {
        return Err(bad(
            "Yolo mode gives each request of the bot in this chat a yes with no question, but for one that leaves the sandbox. Give agreed: true. `botkins chats project <chat> --mode yolo --yes` does so after it shows what the mode gives.",
        ));
    }
    let args = vec![found.at("id").clone(), project.map_or(Value::Null, |project| project.at("id").clone()), json!(mode), options.at("folder").clone()];
    req.handler("setChatProject", args).await?;
    fresh(&req, found.text("id").unwrap_or(""))
}

/// The ids of the bots of a channel, as they are named here, the Lead first.
fn channel_bots(req: &Req, bots: &Value) -> Result<Value> {
    let Some(bots) = bots.as_array().filter(|bots| (1..=6).contains(&bots.len())) else { return Err(bad("Name 1 to 6 bots, Lead first.")) };
    if bots.iter().any(|reference| parse_scoped_id(js::trim(&typed(reference))).is_some()) {
        return Err(not_there("Choosing channel bots", "another computer"));
    }
    bots.iter().map(|reference| bot(&req.ws, reference).map(|found| found.at("id").clone())).collect()
}

async fn make_channel(req: Req) -> Result<Value> {
    refuse_focused(&Remote::of(&req)?, "Starting a channel")?;
    let purpose = req.args.0.get(2).cloned().unwrap_or_else(|| json!(""));
    let id = req.handler("createTopicChannel", vec![channel_bots(&req, req.arg(0))?, req.arg(1).clone(), purpose]).await?;
    fresh(&req, id.as_str().unwrap_or(""))
}

/// A channel's title, purpose or team. A new team needs `agreed: true`.
async fn edit_channel(req: Req) -> Result<Value> {
    let found = {
        let remote = Remote::of(&req)?;
        match resolve(&req, &remote, req.arg(0)).await? {
            Found::There(there) => return Err(not_there("Changing a channel", &there.entry.name())),
            Found::Here(found) => found,
        }
    };
    if !found.truthy("topicChannel") {
        return Err(bad("Choose a topic channel."));
    }
    let edits = req.arg(1);
    if edits.has("bots") && edits.at("agreed") != &json!(true) {
        return Err(bad("Confirm replacing the channel team first."));
    }
    let bots =
        if edits.has("bots") { channel_bots(&req, edits.at("bots"))? } else { found.get("botIds").cloned().unwrap_or_else(|| json!([found.at("botId")])) };
    let or = |given: &Value, now: &Value| if given.is_null() { now.clone() } else { given.clone() };
    let title = or(edits.at("title"), found.at("title"));
    let purpose = or(edits.at("purpose"), found.at("topicChannel").at("purpose"));
    let id = req.handler("updateTopicChannel", vec![found.at("id").clone(), bots, title, purpose]).await?;
    fresh(&req, id.as_str().unwrap_or(""))
}

/// A channel's goals, Lead, Brief, history and GitHub repository, each by the window's own call.
async fn work(req: Req) -> Result<Value> {
    let wanted = typed(req.arg(0));
    let lower = wanted.to_lowercase();
    let projects: Vec<Value> = req.ws.read().docs(Docs::Projects).to_vec();
    let named = projects
        .iter()
        .find(|entry| entry.text("id") == Some(wanted.as_str()))
        .or_else(|| projects.iter().find(|entry| entry.text("name").is_some_and(|name| name.to_lowercase() == lower)));
    let id = match named {
        Some(project) => project.at("id").clone(),
        None => chat(&req, &json!(wanted))?.at("id").clone(),
    };
    let project = {
        let state = req.ws.read();
        channel_work::project_of(&state, id.as_str().unwrap_or_default())?.and_then(|project| state.doc(Docs::Projects, &project).cloned())
    };
    let goals = project.as_ref().map(|project| project.at("goals")).filter(|goals| !goals.is_null());
    let input = req.arg(2);
    // A goal is named by its id or by its words.
    let goal_id = || {
        let wanted = input.at("goal");
        let words = if wanted.is_null() { String::new() } else { js::string(wanted).to_lowercase() };
        goals
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|goal| goal.at("id") == wanted || goal.text("text").is_some_and(|text| text.to_lowercase() == words))
            .map(|goal| goal.at("id").clone())
            .ok_or_else(|| coded("NOT_FOUND", "There is no goal like that in this channel."))
    };
    // What was not given is left out, so that the call sees it as not said.
    let only = |keys: &[&str]| keys.iter().filter_map(|key| input.get(*key).map(|value| ((*key).to_owned(), value.clone()))).collect::<Map>();
    match req.arg(1).as_str().unwrap_or_default() {
        "goals" => Ok(goals.cloned().unwrap_or_else(|| json!([]))),
        "goal" => {
            let mut goal = only(&["text", "done"]);
            if input.has("goal") {
                goal.insert("id".into(), goal_id()?);
            }
            req.handler("channelWork.saveGoal", vec![id, Value::Object(goal)]).await
        }
        "goal-remove" => {
            let goal = goal_id()?;
            req.handler("channelWork.removeGoal", vec![id, goal]).await
        }
        "lead" => {
            let lead = bot(&req.ws, input.at("bot"))?.at("id").clone();
            req.handler("channelWork.update", vec![id, json!({ "leadId": lead })]).await
        }
        "brief" => req.handler("channelWork.saveBrief", vec![id, input.at("text").clone()]).await,
        "history" => req.handler("channelWork.history", vec![id]).await,
        "restore" => req.handler("channelWork.restore", vec![id, input.at("version").clone()]).await,
        "repo" => {
            let Some(own) = project.as_ref().and_then(|project| project.text("id")) else { return Ok(Value::Null) };
            let shown = req.shown("projects").unwrap_or_default();
            Ok(shown.as_array().into_iter().flatten().find(|entry| entry.text("id") == Some(own)).map_or(Value::Null, |entry| entry.at("repo").clone()))
        }
        "repositories" => req.handler("channelWork.repositories", vec![id]).await,
        "repo-attach" => req.handler("channelWork.attachRepo", vec![id, Value::Object(only(&["repository", "base"]))]).await,
        "repo-detach" => req.handler("channelWork.detachRepo", vec![id]).await,
        "repo-sync" => req.handler("channelWork.syncRepo", vec![id, json!(input.at("accept") == &json!(true))]).await,
        "repo-resolve" => Ok(json!({ "chat": req.handler("channelWork.resolveConflict", vec![id, input.at("thread").clone()]).await? })),
        _ => {
            Err(bad("Choose goals, goal, goal-remove, lead, brief, history, restore, repo, repo-attach, repo-detach, repo-sync, repo-resolve or repositories."))
        }
    }
}

/// A group chat of 2 to 6 bots, each named once.
async fn group(req: Req) -> Result<Value> {
    refuse_focused(&Remote::of(&req)?, "Starting a group chat")?;
    let Some(bots) = req.arg(0).as_array().filter(|list| !list.is_empty()) else { return Err(bad("Give the bots of the group chat.")) };
    if bots.iter().any(|reference| parse_scoped_id(&typed(reference)).is_some()) {
        return Err(not_there("Starting a group chat", "another computer"));
    }
    let ids: Vec<Value> = bots.iter().map(|reference| bot(&req.ws, reference).map(|found| found.at("id").clone())).collect::<Result<_>>()?;
    let title = if req.arg(1).is_null() { Value::Null } else { json!(text(req.arg(1), 120, "the chat a title (up to 120 characters)")?) };
    let id = req.handler("createGroupChat", vec![Value::Array(ids), title]).await?;
    fresh(&req, id.as_str().unwrap_or(""))
}

fn keeping(api: &mut Api) {
    api.add("chats.rename", rename);
    api.add("chats.regenerateTitle", regenerate_title);
    api.add("chats.delete", delete);
    api.add("chats.react", react);
    api.add("chats.card", card);
    api.add("chats.fork", fork);
    api.add("chats.reset", |req| change_fork(req, "reset"));
    api.add("chats.switchFork", |req| change_fork(req, "switch"));
    api.add("chats.compact", compact);
    api.add("chats.flags", flags);
    api.add("chats.read", read);
    api.add("chats.projectLook", project_look);
    api.add("chats.project", project);
    api.add("chats.channel.create", make_channel);
    api.add("chats.channel.edit", edit_channel);
    api.add("chats.channel.work", work);
    api.add("chats.group", group);
}

/// The answer to a turn that was sent again.
fn sent_again(mut shown: Value, run: Value) -> Value {
    if let Some(map) = shown.as_object_mut() {
        map.insert("runId".into(), run);
        map.insert("started".into(), json!(true));
    }
    shown
}

/// Sends a turn of another computer again.
async fn retry_there(remote: &Remote<'_>, entry: &Entry, chat: &Value, run: &Value) -> Result<Value> {
    if chat_working(&entry.snapshot, chat.text("id").unwrap_or("")) {
        return Err(bad(WORKING));
    }
    remote.call(entry.id(), "retry", vec![run.clone()]).await?;
    Ok(sent_again(there_view(entry, chat), entry.scope(run)))
}

/// Sends the message of a stopped or failed turn again. `ref` is the turn's id, or a chat, for its latest turn.
async fn retry(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let wanted = req.arg(0).as_str().map(js::trim).unwrap_or("").to_owned();
    let parsed = parse_scoped_id(&wanted);
    let focused = remote.focused().is_some();
    // A turn of another computer by its id.
    let there = if focused {
        let entry = remote.ready().await?;
        let id = parsed.as_ref().filter(|parsed| parsed.host_id == entry.id()).map_or(wanted.clone(), |parsed| parsed.raw_id.clone());
        Some((entry, id))
    } else if remote.unified() {
        parsed.and_then(|parsed| remote.entry(&parsed.host_id).map(|entry| (entry, parsed.raw_id)))
    } else {
        None
    };
    if let Some((entry, id)) = &there
        && let Some(run) = entry.snapshot.list("runs").iter().find(|run| run.text("id") == Some(id.as_str()))
    {
        let chat = entry.chats().iter().find(|chat| chat.at("id") == run.at("chatId"));
        let chat = chat.ok_or_else(|| coded("NOT_FOUND", "This chat is no longer available."))?;
        return retry_there(&remote, entry, chat, run.at("id")).await;
    }
    let none = || coded("NOT_FOUND", "This chat has no turn to send again.");
    // A turn of this computer by its id (not looked for while another computer is focused).
    let run = req.ws.read().runs().iter().find(|run| run.id == wanted).map(|run| (run.id.clone(), run.chat_id.clone()));
    let (run_id, chat_id) = match run.filter(|_| !focused) {
        Some((run_id, chat_id)) => (run_id, crate::lookup::chat_head(&req.ws, &chat_id).map(|_| chat_id)?),
        None => match resolve(&req, &remote, req.arg(0)).await? {
            Found::There(there) => {
                let run = run_there(&there).ok_or_else(none)?;
                return retry_there(&remote, &there.entry, &there.chat, run.at("id")).await;
            }
            Found::Here(found) => {
                let id = found.text("id").unwrap_or("").to_owned();
                (js::string(latest_turn(&req, &id).ok_or_else(none)?.at("id")), id)
            }
        },
    };
    if req.ws.active.has(&chat_id) {
        return Err(bad(WORKING));
    }
    req.handler("retry", vec![json!(run_id)]).await?;
    Ok(sent_again(fresh(&req, &chat_id)?, json!(run_id)))
}

/// The messages that wait for the chat to be free, and the id the chat is named by.
fn line_of(req: &Req, found: &Found) -> (Vec<Value>, String) {
    match found {
        Found::There(there) => (there.entry.snapshot.at("queued").list(&there.raw).to_vec(), there.id.clone()),
        Found::Here(chat) => {
            let id = chat.text("id").unwrap_or("").to_owned();
            (queued(req, &id), id)
        }
    }
}

/// The messages that wait for the chat to be free, in order.
async fn queue(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let (list, _) = line_of(&req, &resolve(&req, &remote, req.arg(0)).await?);
    Ok(Value::Array(
        list.iter()
            .enumerate()
            .map(|(index, entry)| {
                let text = if entry.at("text").is_null() { String::new() } else { js::string(entry.at("text")) };
                json!({"position": index + 1, "id": entry.at("id"), "text": js::head(&text, 500), "attachments": entry.at("attachments").as_array().map_or(0, Vec::len)})
            })
            .collect(),
    ))
}

/// `chats.unqueue` and `chats.sendNow`: what is done with a waiting message, which `item` names by its id or position.
async fn in_line(req: Req, call: &'static str, done: &'static str) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    let (list, id) = line_of(&req, &found);
    let item = waiting_in(&list, &id, req.arg(1))?.at("id").clone();
    let title = match found {
        Found::There(there) => {
            remote.call(there.entry.id(), call, vec![json!(there.raw), item.clone()]).await?;
            there.chat.get("title").cloned()
        }
        Found::Here(chat) => {
            req.handler(call, vec![chat.at("id").clone(), item.clone()]).await?;
            Some(chat.at("title").clone())
        }
    };
    Ok(view([("id", Some(json!(id))), ("title", title), ("item", Some(item)), (done, Some(json!(true)))]))
}

/// The helpers and background commands of a turn that work now.
fn working_helpers(agents: &[Value], steps: &[Value]) -> Value {
    let row = |entry: &Value, kind: &str, name: &str| {
        view([
            ("id", entry.get("id").cloned()),
            ("kind", Some(json!(kind))),
            ("name", Some(json!(label(entry.at(name))))),
            ("stoppable", Some(json!(entry.yes("stoppable")))),
        ])
    };
    let helpers = agents.iter().filter(|agent| agent.text("status") == Some("Running")).map(|agent| row(agent, "helper", "name"));
    let commands = steps.iter().filter(|step| step.truthy("background") && step.text("status") == Some("Running"));
    Value::Array(helpers.chain(commands.map(|step| row(step, "command", "label"))).collect())
}

/// The helpers and background commands of the chat's turn that work now. Empty when the chat is not working.
async fn helpers(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            let working = |run: &&Value| run.text("chatId") == Some(there.raw.as_str()) && run.text("status") == Some("Working");
            let run = there.entry.snapshot.list("runs").iter().find(working);
            return Ok(run.map_or_else(|| json!([]), |run| working_helpers(run.list("agents"), run.list("steps"))));
        }
        Found::Here(found) => found,
    };
    let id = found.text("id").unwrap_or("");
    let run = if req.ws.active.has(id) {
        let state = req.ws.read();
        state.runs().iter().find(|run| run.chat_id == id && run.status == "Working").map(|run| {
            let steps: Vec<Value> = run.steps.iter().map(|step| serde_json::to_value(step).unwrap_or(Value::Null)).collect();
            (run.field("agents"), steps)
        })
    } else {
        None
    };
    let (agents, steps) = run.unwrap_or((Value::Null, Vec::new()));
    Ok(working_helpers(agents.as_array().map_or(&[], Vec::as_slice), &steps))
}

/// Stops a chat's active turn (if any), leaving the service and other chats running.
async fn stop(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let (id, title, stopped) = match resolve(&req, &remote, req.arg(0)).await? {
        Found::There(there) => {
            let request = there.chat.at("externalTaskRequestId");
            let working = chat_working(&there.entry.snapshot, &there.raw);
            let stopped = working || truth(request);
            if stopped {
                let args = if working { vec![json!(there.raw)] } else { vec![json!(there.raw), request.clone()] };
                remote.call(there.entry.id(), "stop", args).await?;
            }
            (there.id.clone(), there.chat.get("title").cloned(), stopped)
        }
        Found::Here(found) => {
            let id = found.text("id").unwrap_or("").to_owned();
            let working = req.ws.active.has(&id);
            if working {
                req.handler("stop", vec![json!(id)]).await?;
            }
            (id, Some(found.at("title").clone()), working)
        }
    };
    Ok(view([("id", Some(json!(id))), ("title", title), ("stopped", Some(json!(stopped)))]))
}

/// Stops one helper or background command of the chat's turn and leaves the turn working.
async fn stop_helper(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    let id = match &found {
        Found::There(there) => there.id.clone(),
        Found::Here(chat) => js::string(chat.at("id")),
    };
    let item = text(req.arg(1), 1024, &format!("the id of a helper or command (`botkins chats stop-helper {id}` lists them)"))?;
    let title = match found {
        Found::There(there) => {
            remote.call(there.entry.id(), "stopHelper", vec![json!(there.raw), json!(item)]).await?;
            there.chat.get("title").cloned()
        }
        Found::Here(chat) => {
            req.handler("stopHelper", vec![json!(id), json!(item)]).await?;
            Some(chat.at("title").clone())
        }
    };
    Ok(view([("id", Some(json!(id))), ("title", title), ("item", Some(json!(item))), ("stopped", Some(json!(true)))]))
}

/// What "@" and "#" offer in a chat's message box: its projects, wiki pages, files and bots.
async fn mentions(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    refuse_focused(&remote, "Listing chat mentions")?;
    let (chat_ref, bot_ref) = (req.arg(0), req.arg(1));
    if chat_ref.is_null() == bot_ref.is_null() {
        return Err(bad("Give a chat, or a bot, not both."));
    }
    if chat_ref.is_null() {
        if parse_scoped_id(&typed(bot_ref)).is_some() {
            return Err(not_there("Listing chat mentions", "another computer"));
        }
        return req.handler("mentionables", vec![Value::Null, bot(&req.ws, bot_ref)?.at("id").clone()]).await;
    }
    match resolve(&req, &remote, chat_ref).await? {
        Found::There(there) => Err(not_there("Listing chat mentions", &there.entry.name())),
        Found::Here(found) => req.handler("mentionables", vec![found.at("id").clone(), Value::Null]).await,
    }
}

/// A side question: the chat's model answers it from the conversation, and the answer is not added to the chat.
async fn aside(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let found = resolve(&req, &remote, req.arg(0)).await?;
    let question = text(req.arg(1), 32000, "a question")?;
    let (id, title, answer) = match found {
        Found::There(there) => {
            let answer = remote.call(there.entry.id(), "sideQuestion", vec![json!(there.raw), json!(question)]).await?;
            (json!(there.id), there.chat.get("title").cloned(), answer)
        }
        Found::Here(chat) => {
            let answer = req.handler("sideQuestion", vec![chat.at("id").clone(), json!(question)]).await?;
            (chat.at("id").clone(), Some(chat.at("title").clone()), answer)
        }
    };
    Ok(view([("id", Some(id)), ("title", title), ("answer", Some(answer))]))
}

fn turns(api: &mut Api) {
    api.add("chats.retry", retry);
    api.add("chats.queue", queue);
    // Takes a waiting message out of the line.
    api.add("chats.unqueue", |req| in_line(req, "unqueue", "removed"));
    // Moves a waiting message to the front and sends it now.
    api.add("chats.sendNow", |req| in_line(req, "sendNow", "sent"));
    api.add("chats.helpers", helpers);
    api.add("chats.stop", stop);
    api.add("chats.stopHelper", stop_helper);
    api.add("chats.mentions", mentions);
    api.add("chats.aside", aside);
}

/// Refuses a call about the sections while this terminal is focused on another computer.
fn own_sections(req: &Req) -> Result<()> {
    refuse_focused(&Remote::of(req)?, "Managing chat sections")
}

fn section_calls(api: &mut Api) {
    // The owner's sections in their order, each with how many chats are in it.
    api.now("chats.sections", |req| {
        own_sections(req)?;
        let (list, of) = sections(req)?;
        let inside: Vec<String> = jsons(req).iter().filter(|entry| !truth(entry.at("temporary"))).map(|entry| js::string(entry.at("id"))).collect();
        let held: Vec<(&String, &Value)> = of.iter().filter(|(id, _)| inside.contains(id)).collect();
        let counted: Vec<Value> = list
            .iter()
            .map(
                |entry| json!({"id": entry.at("id"), "name": entry.at("name"), "chats": held.iter().filter(|(_, section)| *section == entry.at("id")).count()}),
            )
            .collect();
        Ok(json!({"sections": counted, "without": inside.len() - held.len()}))
    });
    api.add("chats.sections.add", |req| async move {
        own_sections(&req)?;
        let given = text(req.arg(0), 200, "the section a name")?;
        let id = req.handler(&format!("{SECTIONS}addSection"), vec![json!(given)]).await?;
        let name = sections(&req)?.0.iter().find(|entry| entry.at("id") == &id).map(|entry| entry.at("name").clone()).unwrap_or(json!(given));
        Ok(json!({"id": id, "name": name}))
    });
    api.add("chats.sections.rename", |req| async move {
        own_sections(&req)?;
        let found = section(&req, req.arg(0))?;
        let name = text(req.arg(1), 200, "the section a name")?;
        req.handler(&format!("{SECTIONS}renameSection"), vec![found.at("id").clone(), json!(name)]).await?;
        let now = sections(&req)?.0.iter().find(|entry| entry.at("id") == found.at("id")).map(|entry| entry.at("name").clone());
        Ok(view([("id", Some(found.at("id").clone())), ("name", now)]))
    });
    // The section goes. Its chats stay, in no section.
    api.add("chats.sections.delete", |req| async move {
        own_sections(&req)?;
        let found = section(&req, req.arg(0))?;
        req.handler(&format!("{SECTIONS}deleteSection"), vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "id": found.at("id"), "name": found.at("name")}))
    });
    // The order of the sections, by name or id. Sections not named keep their place after the named ones.
    api.add("chats.sections.order", |req| async move {
        own_sections(&req)?;
        let Some(references) = req.arg(0).as_array().filter(|list| !list.is_empty()) else { return Err(bad("Give the sections in the order you want.")) };
        let ids: Vec<Value> = references.iter().map(|reference| section(&req, reference).map(|found| found.at("id").clone())).collect::<Result<_>>()?;
        req.handler(&format!("{SECTIONS}orderSections"), vec![Value::Array(ids)]).await?;
        Ok(Value::Array(sections(&req)?.0.iter().map(|entry| json!({"id": entry.at("id"), "name": entry.at("name")})).collect()))
    });
    // Puts a chat in a section, or in none (`null`).
    api.add("chats.sections.set", |req| async move {
        let remote = Remote::of(&req)?;
        refuse_focused(&remote, "Managing chat sections")?;
        let found = match resolve(&req, &remote, req.arg(0)).await? {
            Found::There(there) => return Err(not_there("Setting a chat section", &there.entry.name())),
            Found::Here(found) => found,
        };
        let target = if req.arg(1).is_null() { None } else { Some(section(&req, req.arg(1))?) };
        let id = target.as_ref().map_or(Value::Null, |target| target.at("id").clone());
        req.handler(&format!("{SECTIONS}setSection"), vec![found.at("id").clone(), id.clone()]).await?;
        Ok(json!({"id": found.at("id"), "title": found.at("title"), "sectionId": id, "section": target.map_or(Value::Null, |target| target.at("name").clone())}))
    });
}

/// A row for people and scripts. The apps get the state beside a `status` that older ones understand; here it is the status.
fn true_status(mut child: Value) -> Value {
    let state = child.at("state").clone();
    if state.is_string() {
        child.drop_field("state");
        child.put("status", state);
    }
    child
}

fn worker_calls(api: &mut Api) {
    // Every subagent, teammate, handed over task and background command that works now or ended lately. `chat` keeps one
    // chat's. Here `status` is the state itself: "running", "waiting" (on the person), "review", "queued", "held" (it waits
    // for another task), "done", "failed" or "stopped".
    api.add("workers.list", |req| async move {
        let remote = Remote::of(&req)?;
        refuse_focused(&remote, "Listing workers")?;
        let only = if req.arg(0).is_null() {
            None
        } else {
            match resolve(&req, &remote, req.arg(0)).await? {
                Found::There(there) => return Err(not_there("Listing workers", &there.entry.name())),
                Found::Here(found) => Some(found.at("id").clone()),
            }
        };
        let list = req.shown("childWork").and_then(|list| list.as_array().cloned()).unwrap_or_default();
        Ok(Value::Array(list.into_iter().filter(|child| only.as_ref().is_none_or(|only| child.at("chatId") == only)).map(true_status).collect()))
    });
    // One worker in full: its task, its steps and its result.
    api.add("workers.show", |req| async move {
        refuse_focused(&Remote::of(&req)?, "Inspecting workers")?;
        let found = worker(&req, req.arg(0))?;
        Ok(true_status(req.handler("childWorkDetail", vec![found.at("chatId").clone(), found.at("id").clone()]).await?))
    });
    // Stops one worker that runs. The chat it came from goes on.
    api.add("workers.stop", |req| async move {
        refuse_focused(&Remote::of(&req)?, "Stopping workers")?;
        let found = worker(&req, req.arg(0))?;
        if !["running", "waiting"].iter().any(|status| found.at("status") == &json!(status)) {
            return Err(bad("That worker has already ended."));
        }
        req.handler("stopHelper", vec![found.at("chatId").clone(), found.at("id").clone()]).await?;
        let mut out = json!({"id": found.at("id"), "label": found.at("label"), "chatId": found.at("chatId")});
        let flag = if found.at("kind") == &json!("mcp") { "stopRequested" } else { "stopped" };
        out.put(flag, json!(true));
        Ok(out)
    });
    // Writes to a subagent: it steers one that works and continues one that finished.
    api.add("workers.message", |req| async move {
        refuse_focused(&Remote::of(&req)?, "Writing to workers")?;
        let found = worker(&req, req.arg(0))?;
        if !truth(found.at("messageable")) {
            return Err(bad("That worker can't take messages."));
        }
        let words = if req.arg(1).is_null() { String::new() } else { js::string(req.arg(1)) };
        let sent = req.handler("messageWorker", vec![found.at("chatId").clone(), found.at("id").clone(), json!(words)]).await?;
        let mut receipt = json!({"id": found.at("id"), "label": found.at("label"), "chatId": found.at("chatId"), "delivery": sent.at("delivery")});
        if let (Some(thread), Some(job)) = (sent.filled("thread_id"), sent.filled("job_id")) {
            receipt.put("thread_id", thread);
            receipt.put("job_id", job);
        }
        Ok(receipt)
    });
}

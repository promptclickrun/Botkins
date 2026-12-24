//! The one view of a channel that leaves this computer, and waiting for it to change. Follows the same
//! part of desktop/desktop/guests.mjs: everything a guest can read is put together here, from the
//! link's own channel, with secrets, guest links and folders taken out.

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock, atomic::Ordering},
    time::Duration,
};

use bk_base::{Json, Map, Value, js, json, now_ms, time};
use bk_cards::{
    artifact_files::{Details, chunk, file_details},
    artifacts::Ctx,
    path_detector::find_path_spans,
};
use bk_core::{
    Workspace,
    channel::Channel,
    people::{agent_text, person_name},
    queued,
};
use bk_projects::notes::{Facts, Filter, Notes};
use bk_state::{Bot, Message};
use bk_wiki::wiki::{Page, access::records};
use regex::Regex;

use crate::{
    Answer, Fail, Guests,
    folders::without_folders,
    refused, refused_saying,
    store::{Link, channel_for, digest, id_of},
};

const MESSAGES: usize = 100;
const MESSAGE_CHARS: usize = 12_000;
const PAGE_CHARS: usize = 60_000;
/// What a guest may download.
const FILE_MAX: u64 = 25 * 1024 * 1024;
pub(crate) const CHUNK: usize = 256 * 1024;
/// How long a browser's request for the view may wait for something new.
const WAIT: i64 = 25_000;
/// At once: each holds a place on the relay connection the owner's own phones share.
const WAITERS: usize = 24;
/// A reply is written many times a second. One look is enough for all of what came just now.
const SETTLE: Duration = Duration::from_millis(250);

/// What JavaScript's `\s` matches.
pub(crate) const SPACE: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

pub(crate) fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a fixed pattern")
}

/// Text as a guest reads it: no secret this computer knows, no guest link, and no folder of this
/// computer. A path is said by its name.
pub(crate) fn clean(ws: &Workspace, text: &str, limit: usize) -> String {
    tidy(&ws.scrub(text), limit)
}

/// [`clean`] for text that has no secrets left in it.
pub(crate) fn tidy(scrubbed: &str, limit: usize) -> String {
    static GUEST_LINK: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r#"(?i)https?://[^{SPACE}<>()"']+/g#[^{SPACE}<>()"']+"#)));
    static MEDIA_LINE: LazyLock<Regex> =
        LazyLock::new(|| pattern(&format!(r"(?i)(\A|[\n\r\x{{2028}}\x{{2029}}])[{SPACE}]*MEDIA:[^\n\r\x{{2028}}\x{{2029}}]*")));
    static BLANKS: LazyLock<Regex> = LazyLock::new(|| pattern(r"\n{3,}"));
    let out = without_folders(&GUEST_LINK.replace_all(scrubbed, "[guest link]"));
    let out = MEDIA_LINE.replace_all(&out, "$1");
    let out = BLANKS.replace_all(&out, "\n\n");
    let out = js::trim(&out);
    if js::len(out) > limit { format!("{}…", js::head(out, limit)) } else { out.to_owned() }
}

/// The bots of a channel.
pub(crate) fn bot_ids(channel: &Channel) -> Vec<String> {
    let texts = |ids: &[Value]| ids.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>();
    let chat = channel.chat;
    let own = || chat.and_then(|chat| chat.bot_ids.clone());
    let ids = match chat.filter(|chat| chat.extra.truthy("topicChannel")) {
        Some(chat) => own().unwrap_or_else(|| vec![chat.bot_id.clone()]),
        None => match channel.project.map(|project| project.at("channel").at("botIds")).filter(|ids| !ids.is_null()) {
            Some(ids) => texts(ids.as_array().map(Vec::as_slice).unwrap_or_default()),
            None => {
                let coordinator = channel.project.and_then(|project| project.at("coordinator").text("botId"));
                own().unwrap_or_default().into_iter().chain(coordinator.map(str::to_owned)).collect()
            }
        },
    };
    let mut seen = HashSet::new();
    ids.into_iter().filter(|id| !id.is_empty() && seen.insert(id.clone())).collect()
}

fn look_of(bot: &Bot) -> Option<Value> {
    let look = bot.extra.object("look")?;
    let mut out = Map::new();
    for key in ["head", "palette"] {
        if let Some(value) = look.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    Some(Value::Object(out))
}

/// The id a guest is given for something of the channel.
pub(crate) fn handle(link: &str, kind: &str, id: &str) -> String {
    let mut digest = digest(&[link, kind, id]);
    digest.truncate(22);
    digest
}

/// A file of the channel: what the disk says of it, and its row.
pub(crate) type File = (Details, Value);

fn file_view(ws: &Workspace, link: &str, (info, artifact): &File) -> Value {
    let id = artifact.text("id").unwrap_or_default();
    let name = clean(ws, artifact.filled("title").unwrap_or(&info.name), 200);
    let mut out = json!({ "id": handle(link, "file", id), "name": name, "kind": info.kind, "mime": info.mime });
    if let (Some(size), Value::Object(out)) = (info.size, &mut out) {
        out.insert("size".into(), size.into());
    }
    out
}

impl Guests {
    /// The channel's files: those sent or shown in its conversation, and those a person put on its
    /// list. Not what a tool touched.
    pub(crate) fn files(&self, ws: &Workspace, link: &Link) -> Vec<File> {
        let state = ws.read();
        let Some(channel) = channel_for(&state, link) else { return Vec::new() };
        let listed = channel.project.map(|project| project.list("artifacts")).unwrap_or_default();
        let mut ids: Vec<String> = listed.iter().filter_map(Value::as_str).map(str::to_owned).collect();
        if let Some(chat) = channel.chat {
            ids.extend(self.parts.artifacts.ids_of_chat(&chat.id, &["upload", "media"]));
        }
        let cx = Ctx { ws, state: &state };
        let (mut tried, mut seen) = (HashSet::new(), HashSet::new());
        let mut out: Vec<File> = Vec::new();
        for id in ids {
            if !tried.insert(id.clone()) {
                continue;
            }
            let Some((info, artifact)) = self.parts.artifacts.entry(&cx, &id, &|_| true, None) else { continue };
            if info.kind == "folder" || !seen.insert(info.path.clone()) {
                continue;
            }
            out.push((info, artifact));
        }
        let time = |file: &File| file.1.at("time").as_f64().unwrap_or_default();
        out.sort_by(|a, b| time(b).total_cmp(&time(a)));
        out.truncate(200);
        out
    }

    /// The project's own page and the pages under it. A page that only links to the project is about
    /// something else, and one whose name fits two projects may be about the other.
    fn wiki(&self, ws: &Workspace, link: &Link) -> Vec<Page> {
        let Some(project) = channel_for(&ws.read(), link).and_then(|channel| channel.project.and_then(|project| project.text("id")).map(str::to_owned)) else {
            return Vec::new();
        };
        let scan = self.parts.wiki.scan();
        let pages: Vec<&Page> = scan.pages.values().filter(|page| !page.template).collect();
        let roots: Vec<&Page> = {
            let state = ws.read();
            pages.iter().copied().filter(|page| matches!(records(&state, page).as_slice(), [only] if only.id == project)).collect()
        };
        let folders: Vec<String> = roots.iter().map(|page| format!("{}/", js::head(&page.path, js::len(&page.path).saturating_sub(3)))).collect();
        let is_root = |page: &Page| roots.iter().any(|root| root.path == page.path);
        let under = pages.iter().copied().filter(|page| !is_root(page) && folders.iter().any(|folder| page.path.starts_with(folder.as_str())));
        roots.iter().copied().chain(under).take(100).cloned().collect()
    }

    fn notes(&self, ws: &Workspace, link: &Link) -> Vec<Value> {
        let (project, facts) = {
            let state = ws.read();
            let Some(project) = channel_for(&state, link).and_then(|channel| channel.project.and_then(|project| project.text("id")).map(str::to_owned)) else {
                return Vec::new();
            };
            (project, Facts::new(&state, None))
        };
        let filter = Filter { project_id: Some(project), ..Filter::default() };
        match Notes::new().page(ws, &facts, &filter, &json!({ "limit": 50 }), &|_| true) {
            Ok(page) => page.list("notes").to_vec(),
            Err(error) => {
                tracing::warn!("A channel's notes could not be read for a guest: {error}");
                Vec::new()
            }
        }
    }

    fn messages(&self, ws: &Workspace, link: &str, guest: &Value, chat_id: &str, files: &[File]) -> Vec<Value> {
        let team = ws.team();
        let state = ws.read();
        let Some(chat) = state.chat(chat_id) else { return Vec::new() };
        let guest_id = guest.filled("id");
        let chips = |paths: Vec<&str>| -> Vec<Value> {
            paths
                .into_iter()
                .filter_map(|path| {
                    let real = file_details(path)?.path;
                    files.iter().find(|(info, _)| info.path == real)
                })
                .map(|file| file_view(ws, link, file))
                .collect()
        };
        let mut out = Vec::new();
        let start = chat.messages.len().saturating_sub(MESSAGES);
        for (at, message) in chat.messages.since(start).enumerate() {
            let index = start + at;
            if !shown(message) {
                continue;
            }
            let said = message.text.as_deref().unwrap_or_default();
            let text = clean(ws, said, MESSAGE_CHARS);
            let assistant = message.role == "assistant";
            let mut paths: Vec<&str> = message.attachments.iter().flatten().filter_map(|attachment| attachment.text("path")).collect();
            let media: Vec<String> =
                if assistant { find_path_spans(said).into_iter().filter(|span| span.media).map(|span| span.path).collect() } else { Vec::new() };
            paths.extend(media.iter().map(String::as_str));
            let attached = chips(paths);
            if text.is_empty() && attached.is_empty() {
                continue;
            }
            let extra = &message.extra;
            let by = if assistant {
                let bot = state.bot(message.bot_id.as_deref().unwrap_or(&chat.bot_id));
                let mut by = json!({ "kind": "bot", "name": bot.map_or("Bot", |bot| bot.name.as_str()) });
                if let (Some(look), Value::Object(by)) = (bot.and_then(look_of), &mut by) {
                    by.insert("look".into(), look);
                }
                by
            } else if let Some(from) = extra.object("from") {
                if from.text("kind") == Some("guest") {
                    let mut by = json!({ "kind": "guest" });
                    if let Value::Object(by) = &mut by {
                        if let Some(name) = from.get("name") {
                            by.insert("name".into(), name.clone());
                        }
                        if guest_id.is_some() && from.text("id") == guest_id {
                            by.insert("you".into(), true.into());
                        }
                    }
                    by
                } else {
                    let name = Some(agent_text(from.text("name"), 60)).filter(|name| !name.is_empty()).unwrap_or_else(|| "Bot".into());
                    json!({ "kind": "bot", "name": name })
                }
            } else {
                let author = extra.at("author");
                let member = author.filled("memberId");
                let name = Some(person_name(&team, member.unwrap_or("owner")))
                    .filter(|name| !name.is_empty())
                    .or_else(|| Some(agent_text(author.text("name"), 60)).filter(|name| !name.is_empty()))
                    .unwrap_or_else(|| if member.is_some() { "Member".into() } else { "Owner".into() });
                json!({ "kind": "person", "name": name })
            };
            let time = message.time.unwrap_or(0);
            let mut body = Map::new();
            body.insert("by".into(), by);
            body.insert("text".into(), text.into());
            body.insert("at".into(), time.into());
            if let Some(quote) = extra.filled("quote") {
                body.insert("quote".into(), clean(ws, quote, 400).into());
            }
            if !attached.is_empty() {
                body.insert("files".into(), Value::Array(attached));
            }
            if message.interim == Some(true) {
                body.insert("partial".into(), true.into());
            }
            let mut version = digest(&[&js::stringify(&Value::Object(body.clone()))]);
            version.truncate(10);
            let id = handle(link, "message", &format!("{}:{index}:{time}", chat.id));
            let mut entry = Map::new();
            entry.insert("id".into(), id.into());
            entry.insert("v".into(), version.into());
            entry.extend(body);
            out.push(Value::Object(entry));
        }
        // What this guest sent while a bot was busy, at the time it was sent: the same look twice has to
        // be the same view. Another guest's waiting message is not shown until it is in.
        let waiting = queued(&state, chat_id).iter().filter(|item| {
            let from = item.at("from");
            from.text("kind") == Some("guest") && guest_id.is_some() && from.text("id") == guest_id
        });
        for item in waiting {
            let at = item.at("from").at("at");
            out.push(json!({
                "id": handle(link, "queued", item.text("id").unwrap_or_default()), "v": "q",
                "by": { "kind": "guest", "name": guest.text("name").unwrap_or_default(), "you": true },
                "text": clean(ws, item.text("text").unwrap_or_default(), MESSAGE_CHARS),
                "at": if at.is_null() { json!(0) } else { at.clone() }, "waiting": true,
            }));
        }
        out
    }

    pub(crate) fn view(&self, ws: &Arc<Workspace>, link: &Link, guest: &Value) -> Answer<Value> {
        let id = id_of(link);
        let (title, purpose, chat_id, ids) = {
            let state = ws.read();
            let Some(channel) = channel_for(&state, link) else { return refused("gone") };
            (channel.title.clone(), channel.purpose.clone(), channel.chat.map(|chat| chat.id.clone()), bot_ids(&channel))
        };
        let files = self.files(ws, link);
        let wiki = self.wiki(ws, link);
        let notes = self.notes(ws, link);
        let messages = chat_id.as_deref().map(|chat| self.messages(ws, id, guest, chat, &files)).unwrap_or_default();
        let active = chat_id.as_deref().and_then(|chat| ws.active.get(chat)).filter(|turn| !turn.state().ended);
        let state = ws.read();
        let working = active.and_then(|turn| {
            let speaker = turn.state().live.speaker.clone();
            let chat = chat_id.as_deref().and_then(|chat| state.chat(chat))?;
            state.bot(speaker.as_deref().unwrap_or(&chat.bot_id)).map(|bot| bot.name.clone()).filter(|name| !name.is_empty())
        });
        let bots: Vec<Value> = ids
            .iter()
            .filter_map(|id| state.bot(id).filter(|bot| bot.hidden != Some(true)))
            .map(|bot| {
                let mut out = json!({ "name": bot.name });
                if let (Some(look), Value::Object(out)) = (look_of(bot), &mut out) {
                    out.insert("look".into(), look);
                }
                out
            })
            .collect();
        drop(state);
        let mut you = Map::new();
        you.insert("name".into(), guest.text("name").unwrap_or_default().into());
        for (key, from) in [("access", "access"), ("expiresAt", "expiresAt")] {
            if let Some(value) = link.get(from) {
                you.insert(key.into(), value.clone());
            }
        }
        let file_list = files.iter().map(|file| {
            let mut out = file_view(ws, id, file);
            if let Value::Object(out) = &mut out {
                let time = file.1.at("time");
                out.insert("at".into(), if time.is_null() { json!(0) } else { time.clone() });
            }
            out
        });
        let pages = wiki.iter().map(|page| {
            json!({ "id": handle(id, "page", &page.path), "title": clean(ws, &page.title, 200), "summary": clean(ws, &page.summary, 400), "at": page.updated_at })
        });
        let notes = notes.iter().map(|note| {
            let mut out = Map::new();
            out.insert("id".into(), handle(id, "note", note.text("id").unwrap_or_default()).into());
            if let Some(kind) = note.get("kind") {
                out.insert("kind".into(), kind.clone());
            }
            out.insert("text".into(), clean(ws, note.text("text").unwrap_or_default(), 2000).into());
            out.insert("by".into(), agent_text(note.text("by"), 60).into());
            out.insert("at".into(), note.text("at").and_then(time::parse).unwrap_or(0).into());
            Value::Object(out)
        });
        let mut view = json!({
            "channel": { "title": clean(ws, &title, 200), "purpose": clean(ws, &purpose, 2000) },
            "you": you,
            "bots": bots,
            "messages": messages,
            "files": file_list.collect::<Vec<_>>(),
            "wiki": pages.collect::<Vec<_>>(),
            "notes": notes.collect::<Vec<_>>(),
        });
        if let (Some(working), Value::Object(view)) = (working, &mut view) {
            view.insert("working".into(), working.into());
        }
        Ok(view)
    }

    /// The view, without the messages the browser says it has (`have`: id → version). The same view
    /// twice is only its number.
    pub(crate) fn changes(&self, ws: &Arc<Workspace>, link: &Link, guest: &Value, input: &Value) -> Answer<Value> {
        let mut view = self.view(ws, link, guest)?;
        let mut now = digest(&[&js::stringify(&view)]);
        now.truncate(16);
        if input.text("rev") == Some(&now) {
            return Ok(json!({ "rev": now, "same": true }));
        }
        let have = input.at("have").as_object();
        if let (Some(have), Some(Value::Array(messages))) = (have, view.get_mut("messages")) {
            for message in messages {
                let id = message.text("id").unwrap_or_default();
                if have.get(id).is_some_and(|version| *version == *message.at("v")) {
                    *message = json!({ "id": id, "v": message.at("v") });
                }
            }
        }
        Ok(json!({ "rev": now, "view": view }))
    }

    /// The same, once there is something new, or after a while. Turning the link off answers it at once.
    /// Nothing polls: a change in the workspace wakes it, and with nobody waiting there is no timer.
    pub(crate) async fn news(&self, ws: &Arc<Workspace>, link_id: &str, epoch: &Value, guest: &Value, input: &Value) -> Answer<Value> {
        /// A place among those that wait, given back when the request ends or is dropped.
        struct Waiting<'a>(&'a Guests);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                self.0.waiting.fetch_sub(1, Ordering::SeqCst);
            }
        }
        // Before the first look: a change that comes while it is made wakes the wait that follows.
        let mut changed = ws.notices.changes();
        let link = self.kept.lock().live(ws, link_id)?.clone();
        let first = self.changes(ws, &link, guest, input)?;
        if first.at("same") != &Value::Bool(true) {
            return Ok(first);
        }
        let taken = self.waiting.fetch_add(1, Ordering::SeqCst);
        let _waiting = Waiting(self);
        if taken >= WAITERS {
            return Ok(first);
        }
        let until = (now_ms() + WAIT).min(link.get("expiresAt").and_then(Value::as_f64).map_or(i64::MAX, |at| at as i64));
        loop {
            let left = until - now_ms();
            if left > 0 {
                let wait = tokio::time::timeout(Duration::from_millis(left as u64), changed.changed());
                if matches!(wait.await, Ok(Err(_))) {
                    return Err(Fail::Refused("busy", None));
                }
            }
            tokio::time::sleep(SETTLE).await;
            changed.borrow_and_update();
            let link = self.kept.lock().live(ws, link_id)?.clone();
            if link.get("epoch") != Some(epoch) {
                return refused("off");
            }
            let next = self.changes(ws, &link, guest, input)?;
            if next.at("same") != &Value::Bool(true) || now_ms() >= until {
                return Ok(next);
            }
        }
    }

    /// A page as a guest reads it: its title, and its own words.
    pub(crate) fn page(&self, ws: &Workspace, link: &Link, id: &Value) -> Answer<Value> {
        let Some(page) = self.wiki(ws, link).into_iter().find(|page| Some(handle(id_of(link), "page", &page.path).as_str()) == id.as_str()) else {
            return refused_saying("bad", "That page isn't here any more.");
        };
        let text = clean(ws, &prose(&page), PAGE_CHARS);
        Ok(json!({ "id": id, "title": clean(ws, &page.title, 200), "text": text, "at": page.updated_at }))
    }

    pub(crate) fn file(&self, ws: &Workspace, link: &Link, input: &Value) -> Answer<Value> {
        let wanted = input.at("id").as_str();
        let found = self
            .files(ws, link)
            .into_iter()
            .find(|(_, artifact)| Some(handle(id_of(link), "file", artifact.text("id").unwrap_or_default()).as_str()) == wanted);
        let Some((info, _)) = found else { return refused_saying("bad", "That file isn't here any more.") };
        let size = info.size.unwrap_or_default();
        if size > FILE_MAX {
            return refused_saying("bad", "Files up to 25 MB can be opened here.");
        }
        let offset = input.get("offset").cloned().unwrap_or_else(|| json!(0));
        let part = chunk(&info, &json!({}), Some(&json!({ "offset": offset, "length": CHUNK })))?;
        Ok(json!({ "data": part.at("data"), "next": part.at("nextOffset"), "size": size }))
    }
}

/// What of a chat a guest sees: not an answer to an approval, a job's card, a routine's prompt or a
/// bot's private notice, which are the owner's.
fn shown(message: &Message) -> bool {
    let hidden = ["receipt", "answer", "projectCard", "automatic", "alert", "proactiveRunId", "taskCardId"];
    ["user", "assistant"].contains(&message.role.as_str()) && !hidden.iter().any(|key| message.extra.truthy(key))
}

/// A title or a name without case, spaces or signs, to tell two apart.
pub(crate) fn fold(value: &str) -> String {
    static SIGNS: LazyLock<Regex> = LazyLock::new(|| pattern(r"[^\p{L}\p{N}]+"));
    let normal: String = unicode_normalization::UnicodeNormalization::nfkc(value).collect();
    SIGNS.replace_all(&normal.to_lowercase(), "").into_owned()
}

/// A page's own words: its settings and the title it repeats are the wiki's, not a guest's.
fn prose(page: &Page) -> String {
    static SETTINGS: LazyLock<Regex> = LazyLock::new(|| pattern(r"\A\x{feff}?---\r?\n(?s:.)*?\r?\n---[ \t]*(?:\r?\n|\z)"));
    static HEADING: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r"\A[{SPACE}]*#[ \t]+([^\n]*)\n?")));
    let text = SETTINGS.replace(&page.content, "");
    match HEADING.captures(&text) {
        Some(found) if fold(&found[1]) == fold(&page.title) => text[found[0].len()..].to_owned(),
        _ => text.into_owned(),
    }
}

//! Mentions in a message: "#" names a project, a task, a wiki page or a file in the bot's
//! workspace; "@" addresses a group chat's bots. A message can also carry an item from Today (kind
//! "board"). Follows desktop/desktop/mentions.mjs.
//!
//! The composer lists what can be mentioned ([`Mentions::candidates`]) and sends the chosen records
//! with the message. Before the turn starts, [`bk_core::Mentions::resolve`] checks each one against
//! the chat's bots and turns it into text for the model. The message keeps the mentions for display.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Error, Json, Map, Result, Value, js, json, json::number, json::truthy, os::MetadataExt as _, refuse};
use bk_cards::artifacts::{Artifacts, Ctx};
use bk_core::{Mentioned, Workspace, people::Sender, rules};
use bk_state::{Bot, Chat, Docs, State};

use crate::wiki::{Wiki, access};

/// The most records one message can mention.
pub const MAX_MENTIONS: usize = 12;
/// The name a phone asks about before it sends a Today item with a message (`{ kind: "board", id }`).
pub const BOARD_MENTIONS: &str = "board-mentions-v1";
const MAX_FILES: usize = 300;
const MAX_DEPTH: usize = 4;
const MAX_VISITED: usize = 4000;
const MAX_TASKS: usize = 60;
const SKIP: [&str; 7] = ["node_modules", "dist", "build", "out", "target", "vendor", "__pycache__"];
const WIKI_PAGES: usize = 300;

/// What mentions need of features that other crates keep. Each has an answer for a host without
/// the feature.
pub trait Outside: Send + Sync {
    /// Whether a team member may mention this file: the bot's folder holds every chat's files, so
    /// a member gets only those that are artifacts of a chat they are in (a file a bot made or
    /// was given there, or one inside a folder shared there). `real` has its links resolved.
    fn member_file(&self, _ws: &Workspace, _state: &State, _member: &str, _real: &Path) -> bool {
        false
    }
    /// The names a person may write after "@" to reach an outside agent from this chat.
    fn external_names(&self, _ws: &Workspace, _state: &State, _chat: &Chat, _bots: &[Bot]) -> Vec<String> {
        Vec::new()
    }
    /// Counts of the child tasks under an epic: `{ total, done, … }`.
    fn epic_progress(&self, _ws: &Workspace, _state: &State, _epic: &Value) -> Option<Value> {
        None
    }
}

/// What this crate can answer by itself: the files a member may mention are those the artifact index
/// holds for a chat they are in. The other two have no answer without their features.
pub struct Alone;
impl Outside for Alone {
    fn member_file(&self, ws: &Workspace, state: &State, member: &str, real: &Path) -> bool {
        let Some(artifacts) = ws.get::<Artifacts>() else { return false };
        let cx = Ctx { ws, state };
        let access = artifacts.member_access(cx, member);
        let allowed = |row: &Value| access.in_chat(row.text("chatId").unwrap_or(""));
        artifacts.entry(&cx, &real.to_string_lossy(), &allowed, None).is_some()
    }
}

/// A file that can be mentioned.
struct Found {
    path: PathBuf,
    name: String,
    folder: String,
    place: &'static str,
    modified: f64,
    size: u64,
}

impl Found {
    fn to_json(&self) -> Value {
        json!({"path": self.path.to_string_lossy(), "name": self.name, "folder": self.folder, "where": self.place, "modified": number(self.modified), "size": self.size})
    }
}

/// Files under a folder, newest first. Hidden entries and dependency folders are left out; links
/// are not followed.
fn list_files(root: &Path, place: &'static str, limit: usize) -> Vec<Found> {
    let mut found: Vec<Found> = Vec::new();
    let mut queue: std::collections::VecDeque<(PathBuf, usize)> = [(root.to_path_buf(), 0)].into();
    let mut visited = 0;
    while visited < MAX_VISITED {
        let Some((dir, depth)) = queue.pop_front() else { break };
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        // Node lists a folder in byte order, and the walk stops at a count.
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            visited += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let path = dir.join(&name);
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if depth < MAX_DEPTH && !SKIP.contains(&name.as_str()) {
                    queue.push_back((path, depth + 1));
                }
            } else if kind.is_file()
                && let Ok(info) = bk_base::os::stat(&path)
            {
                let folder = dir.strip_prefix(root).map(|part| part.to_string_lossy().into_owned()).unwrap_or_default();
                // Milliseconds with a fraction, as a JavaScript host reads them.
                let modified = info.mtime() as f64 * 1e3 + info.mtime_nsec() as f64 / 1e6;
                found.push(Found { path, name, folder, place, modified, size: info.len() });
            }
        }
    }
    found.sort_by(|a, b| b.modified.total_cmp(&a.modified));
    found.truncate(limit);
    found
}

/// Node's `basename` with this system's separators.
fn last_part(path: &str) -> String {
    Path::new(path).file_name().map_or_else(String::new, |name| name.to_string_lossy().into_owned())
}

/// Whether `path` is `root` or inside it.
fn inside(root: &Path, path: &Path) -> bool {
    path.starts_with(root)
}

/// The folders whose files a chat may mention: each bot's own folder, and a coding chat's project
/// folders.
fn roots(ws: &Workspace, state: &State, chat: &Chat) -> Vec<(PathBuf, &'static str)> {
    let project_chat = chat.extra.yes("projectChat");
    if rules::is_group(chat) && !project_chat {
        return Vec::new();
    }
    let mut roots: Vec<(PathBuf, &'static str)> = Vec::new();
    let mut add = |path: PathBuf, place: &'static str| {
        if !path.as_os_str().is_empty() && !roots.iter().any(|(seen, _)| *seen == path) {
            roots.push((path, place));
        }
    };
    let files = ws.dir().join("files");
    if project_chat {
        let own = chat.bot_ids.clone().unwrap_or_else(|| vec![chat.bot_id.clone()]);
        own.iter().for_each(|bot| add(files.join(bot), "Bot files"));
        if let Some(project) = rules::project_of(state, chat) {
            let folders: Vec<String> = match project.at("folders") {
                Value::Null => project.filled("folder").map(|folder| vec![folder.to_owned()]).unwrap_or_default(),
                other => other.as_array().into_iter().flatten().map(js::string).collect(),
            };
            folders.into_iter().for_each(|folder| add(PathBuf::from(folder), "Project folder"));
        }
        return roots;
    }
    add(files.join(&chat.bot_id), "Bot files");
    if let Some(folder) = rules::folder_for(state, chat) {
        add(folder, "Project folder");
    }
    roots
}

fn pick(map: &Value, key: &str) -> Option<Value> {
    map.get(key).cloned()
}

fn bot_entry(bot: &Bot) -> Value {
    json!({"id": bot.id, "name": bot.name, "hint": bot.role})
}

fn name_of(state: &State, id: &Value) -> Option<String> {
    state.bots().iter().find(|bot| id.as_str() == Some(bot.id.as_str())).map(|bot| bot.name.clone())
}

const STATUS_NAMES: [(&str, &str); 6] =
    [("later", "Later"), ("ready", "Ready"), ("working", "Working"), ("review", "Review"), ("blocked", "Blocked"), ("done", "Done")];

/// How a Today item's kind is called.
fn board_name(kind: &str) -> &str {
    match kind {
        "feed" => "Feed",
        "idea" => "Ideas",
        "goal" => "Goals",
        other => other,
    }
}

/// The records a message can name, and what the model is told of them.
pub struct Mentions {
    wiki: Arc<Wiki>,
    outside: Arc<dyn Outside>,
}

impl Mentions {
    pub fn new(wiki: Arc<Wiki>, outside: Arc<dyn Outside>) -> Self {
        Self { wiki, outside }
    }

    fn chat_of(state: &State, chat_id: Option<&str>, bot_id: &str) -> Result<Chat> {
        match chat_id.filter(|id| !id.is_empty()) {
            Some(id) => Ok(rules::chat(state, id)?.clone()),
            None => Ok(Chat { bot_id: rules::bot(state, bot_id)?.id.clone(), ..Chat::default() }),
        }
    }

    /// Whether a member can open the space a card is in. A card in no space, or in one that is
    /// gone, is the owner's alone.
    fn opens(ws: &Workspace, state: &State, card: &Value, member: &str) -> bool {
        let space = state.docs(Docs::Spaces).iter().find(|space| space.at("id") == card.at("spaceId") && card.has("spaceId"));
        space.is_some_and(|space| bk_team::space_rules::space_can(&ws.team(), Some(space), member, false).is_some())
    }

    /// What the composer's "@" and "#" menus offer in this chat, or for a bot before its chat
    /// exists. Members can reference shared records and files already shared in a chat.
    ///
    /// Folders are read with the state let go.
    pub fn candidates(&self, ws: &Workspace, chat_id: Option<&str>, bot_id: &str, member: Option<&str>) -> Result<Value> {
        let (plan, files) = {
            let state = ws.read();
            let chat = Self::chat_of(&state, chat_id, bot_id)?;
            let bots: Vec<Bot> = rules::bots_of(&state, &chat)?.into_iter().cloned().collect();
            let plan = match member {
                Some(member) => self.for_member(ws, &state, &chat, &bots, member),
                None => self.for_owner(ws, &state, &chat, &bots),
            };
            let places = roots(ws, &state, &chat);
            ((plan, chat, bots), places)
        };
        let (mut plan, chat, bots) = plan;
        let mut found: Vec<Found> = files.iter().flat_map(|(path, place)| list_files(path, place, MAX_FILES)).collect();
        if let Some(member) = member {
            let state = ws.read();
            found.retain(|file| {
                let real = bk_base::os::realpath(&file.path);
                real.is_ok_and(|real| self.outside.member_file(ws, &state, member, &real))
            });
        }
        found.sort_by(|a, b| b.modified.total_cmp(&a.modified));
        found.truncate(MAX_FILES);
        let may_upload = match member {
            Some(member) => {
                let state = ws.read();
                let sender = Sender { author: Some(json!({"memberId": member}).as_object().cloned().unwrap_or_default()), ..Sender::default() };
                ws.people(&state).grants(&chat, &sender).can("chats", "upload")
            }
            None => true,
        };
        let files = if may_upload { found.iter().map(Found::to_json).collect() } else { Vec::new() };
        plan.insert("files".into(), Value::Array(files));
        // The same order the lists are written in.
        let mut ordered = Map::new();
        for key in ["externalNames", "projects", "tasks", "wiki", "files", "bots"] {
            if let Some(value) = plan.remove(key) {
                ordered.insert(key.into(), value);
            }
        }
        let _ = bots;
        Ok(Value::Object(ordered))
    }

    fn for_member(&self, ws: &Workspace, state: &State, chat: &Chat, bots: &[Bot], member: &str) -> Map {
        let sender = Sender { author: json!({"memberId": member}).as_object().cloned(), ..Sender::default() };
        let people = ws.people(state);
        let access = people.grants(chat, &sender);
        let projects: Vec<&Value> = state
            .docs(Docs::Projects)
            .iter()
            .filter(|project| access.project(project.text("id")) && bots.iter().all(|bot| rules::can_use_project(state, bot, project)))
            .collect();
        let ids: HashSet<&str> = projects.iter().filter_map(|project| project.text("id")).collect();
        let tasks: Vec<Value> = state
            .docs(Docs::Tasks)
            .iter()
            .filter(|task| task.text("projectId").is_some_and(|id| ids.contains(id)) && access.task(task) && task.text("status") != Some("archived"))
            .take(MAX_TASKS)
            .map(|task| {
                let mut out = Map::new();
                out.insert("id".into(), task.at("id").clone());
                out.insert("title".into(), task.at("title").clone());
                out.insert("kind".into(), if task.at("kind").is_null() { "task".into() } else { task.at("kind").clone() });
                for key in ["status", "priority", "projectId"] {
                    if let Some(value) = pick(task, key) {
                        out.insert(key.into(), value);
                    }
                }
                if let Some(status) = pick(task, "status") {
                    out.insert("hint".into(), status);
                }
                Value::Object(out)
            })
            .collect();
        let wiki: Vec<Value> = if access.can("wiki", "view") {
            let refs: Vec<&Bot> = bots.iter().collect();
            access::mentionables(&self.wiki, state, &refs, WIKI_PAGES).into_iter().filter(|page| access.page(page.text("path"))).collect()
        } else {
            Vec::new()
        };
        let mut out = Map::new();
        out.insert(
            "projects".into(),
            projects.iter().map(|project| json!({"id": project.at("id"), "name": project.at("name"), "hint": "Shared project", "current": project.text("id") == chat.project_id.as_deref()})).collect(),
        );
        out.insert("tasks".into(), Value::Array(tasks));
        out.insert("wiki".into(), Value::Array(wiki));
        out.insert("bots".into(), if rules::is_group(chat) { bots.iter().map(bot_entry).collect() } else { Value::Array(Vec::new()) });
        out
    }

    fn for_owner(&self, ws: &Workspace, state: &State, chat: &Chat, bots: &[Bot]) -> Map {
        let mut projects: Vec<(bool, Value)> = state
            .docs(Docs::Projects)
            .iter()
            .filter(|project| bots.iter().all(|bot| rules::can_use_project(state, bot, project)))
            .map(|project| {
                let current = project.text("id") == chat.project_id.as_deref();
                // A coding project shows its folder's name.
                let hint = project.filled("folder").map_or_else(String::new, last_part);
                (current, json!({"id": project.at("id"), "name": project.at("name"), "hint": hint, "current": current}))
            })
            .collect();
        // The chat's own project leads the list.
        projects.sort_by_key(|(current, _)| std::cmp::Reverse(*current));
        let project_names: Vec<(&Value, &Value)> = state.docs(Docs::Projects).iter().map(|project| (project.at("id"), project.at("name"))).collect();
        let all: Vec<&Value> = state.docs(Docs::Tasks).iter().filter(|task| task.text("status") != Some("archived")).collect();
        let updated = |task: &Value| task.at("updatedAt").as_f64().unwrap_or(0.0);
        let mut done: Vec<&Value> = all.iter().copied().filter(|task| task.text("status") == Some("done")).collect();
        done.sort_by(|a, b| updated(b).total_cmp(&updated(a)));
        let mut list: Vec<&Value> = all.iter().copied().filter(|task| task.text("status") != Some("done")).collect();
        list.extend(done.into_iter().take(15));
        let epic = |task: &Value| task.text("kind") == Some("epic");
        list.sort_by(|a, b| epic(b).cmp(&epic(a)).then(updated(b).total_cmp(&updated(a))));
        let tasks: Vec<Value> = list
            .into_iter()
            .take(MAX_TASKS)
            .map(|task| {
                let is_epic = epic(task);
                let progress = if is_epic { self.outside.epic_progress(ws, state, task) } else { None };
                let project = task
                    .filled("projectId")
                    .and_then(|id| project_names.iter().find(|(other, _)| other.as_str() == Some(id)))
                    .map(|(_, name)| js::string(name));
                let assignee = task.filled("botId").and_then(|id| name_of(state, &Value::from(id)));
                let orchestrator = task.filled("orchestratorBotId").and_then(|id| name_of(state, &Value::from(id)));
                let status = task.text("status").unwrap_or_default();
                let first = if is_epic {
                    match progress.as_ref().map(|progress| (progress.at("done").as_i64().unwrap_or(0), progress.at("total").as_i64().unwrap_or(0))) {
                        Some((done, total)) if total > 0 => format!("Epic · {done}/{total} done"),
                        _ => "Epic".to_owned(),
                    }
                } else {
                    STATUS_NAMES.iter().find(|(name, _)| *name == status).map_or(status.to_owned(), |(_, name)| (*name).to_owned())
                };
                let second = if is_epic { orchestrator.map(|name| format!("Orchestrator: {name}")) } else { assignee };
                let hint = [Some(first), second, project].into_iter().flatten().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" · ");
                let mut out = Map::new();
                out.insert("id".into(), task.at("id").clone());
                out.insert("title".into(), task.at("title").clone());
                out.insert("kind".into(), (if is_epic { "epic" } else { "task" }).into());
                for key in ["status", "priority"] {
                    if let Some(value) = pick(task, key) {
                        out.insert(key.into(), value);
                    }
                }
                if truthy(task.at("projectId")) {
                    out.insert("projectId".into(), task.at("projectId").clone());
                }
                out.insert("hint".into(), hint.into());
                Value::Object(out)
            })
            .collect();
        let external = self.outside.external_names(ws, state, chat, bots);
        let refs: Vec<&Bot> = bots.iter().collect();
        let mut out = Map::new();
        if !external.is_empty() {
            out.insert("externalNames".into(), external.into());
        }
        out.insert("projects".into(), projects.into_iter().map(|(_, project)| project).collect());
        out.insert("tasks".into(), Value::Array(tasks));
        // Wiki pages every bot in the chat may use.
        out.insert("wiki".into(), Value::Array(access::mentionables(&self.wiki, state, &refs, WIKI_PAGES)));
        out.insert("bots".into(), if rules::is_group(chat) { bots.iter().map(bot_entry).collect() } else { Value::Array(Vec::new()) });
        out
    }

    /// Takes out of a member's mentions what they may not use.
    fn allowed_for(&self, ws: &Workspace, state: &State, chat: &Chat, author: &Map, mentions: &[Value]) -> Vec<Value> {
        let Some(member) = author.filled("memberId") else { return mentions.to_vec() };
        let people = ws.people(state);
        let sender = Sender { author: json!({"memberId": member}).as_object().cloned(), ..Sender::default() };
        let access = people.grants(chat, &sender);
        let team = ws.team();
        mentions
            .iter()
            .filter(|m| match m.text("kind") {
                Some("file") => {
                    let real = bk_base::os::realpath(js::string(m.at("path")));
                    access.can("chats", "upload") && real.is_ok_and(|real| self.outside.member_file(ws, state, member, &real))
                }
                Some("project") => access.project(m.text("id")),
                Some("wiki") => access.page(m.text("path")),
                Some("task") => access.task(state.docs(Docs::Tasks).iter().find(|task| task.at("id") == m.at("id") && m.has("id")).unwrap_or(&Value::Null)),
                // A card of a space the member cannot open is not there for them, as an unknown id is not.
                Some("board") => {
                    state.key("board").as_array().into_iter().flatten().find(|item| item.at("id") == m.at("id") && m.has("id")).is_some_and(|card| {
                        bk_team::notify_targets::member_sees_bot(Some(&Value::from(member)), Some(&team), Some(card.at("botId")))
                            && Self::opens(ws, state, card, member)
                    })
                }
                _ => false,
            })
            .cloned()
            .collect()
    }
}

/// How a mention is told apart from one of the same record: `kind:id` or `kind:path`.
fn key_of(mention: &Value) -> String {
    let show = |value: Option<&Value>| match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(other) => js::string(other),
    };
    let named = mention.get("id").filter(|id| !id.is_null()).or_else(|| mention.get("path"));
    format!("{}:{}", show(mention.get("kind")), show(named))
}

fn found<'a>(items: &'a [Value], id: &Value) -> Option<&'a Value> {
    items.iter().find(|item| item.at("id") == id)
}

impl bk_core::Mentions for Mentions {
    /// Checks the mentions sent with a message. Gives what the message keeps (`list`) and the text
    /// the model reads after the message (`context`).
    ///
    /// The same grants are checked when the person sends, in case sharing changed since the menu
    /// opened. Anything else is left out before it can reach the prompt, whatever the device sent.
    fn resolve(&self, ws: &Workspace, state: &State, chat: &Chat, mentions: &Value, author: Option<&Map>) -> Result<Mentioned> {
        if mentions.is_null() {
            return Ok(Mentioned::default());
        }
        let Some(all) = mentions.as_array().filter(|all| all.len() <= MAX_MENTIONS) else { refuse!("Mention up to {MAX_MENTIONS} records in one message.") };
        let member = author.and_then(|author| author.filled("memberId"));
        let kept = match author.filter(|_| member.is_some()) {
            Some(author) => self.allowed_for(ws, state, chat, author, all),
            None => all.clone(),
        };
        let bots: Vec<&Bot> = rules::bots_of(state, chat)?;
        let denied = |kind: &str, name: &str| -> Error {
            if bots.len() > 1 {
                Error::new(format!("Not every bot in this chat has access to the {kind} “{name}”."))
            } else {
                Error::new(format!("{} doesn't have access to the {kind} “{name}”.", bots.first().map_or("", |bot| bot.name.as_str())))
            }
        };
        let may_use = |project: &Value| bots.iter().all(|bot| rules::can_use_project(state, bot, project));
        let places: Vec<PathBuf> = roots(ws, state, chat).into_iter().filter_map(|(path, _)| bk_base::os::realpath(path).ok()).collect();
        let projects = state.docs(Docs::Projects);
        let tasks = state.docs(Docs::Tasks);
        let mut list: Vec<Value> = Vec::new();
        let mut parts: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for m in &kept {
            if !seen.insert(key_of(m)) {
                continue;
            }
            match m.text("kind") {
                Some("project") => {
                    let Some(project) = found(projects, m.at("id")).filter(|_| m.has("id")) else { refuse!("A mentioned project no longer exists.") };
                    let name = js::string(project.at("name"));
                    if !may_use(project) {
                        return Err(denied("project", &name));
                    }
                    let open: Vec<&Value> = project.list("todos").iter().filter(|todo| !truthy(todo.at("done"))).collect();
                    list.push(json!({"kind": "project", "id": project.at("id"), "label": project.at("name")}));
                    let mut part = format!("#{name} is a project.");
                    if truthy(project.at("description")) {
                        part += &format!("\nDescription: {}", js::string(project.at("description")));
                    }
                    if member.is_none() && truthy(project.at("folder")) {
                        part += &format!("\nFolder: {}", js::string(project.at("folder")));
                    }
                    let shown = if open.is_empty() {
                        "none".to_owned()
                    } else {
                        open.iter().take(30).map(|todo| js::string(todo.at("text"))).collect::<Vec<_>>().join("; ")
                    };
                    part += &format!("\nOpen to-dos ({}): {shown}", open.len());
                    parts.push(part);
                }
                Some("wiki") => {
                    // The page's text goes to the model with the message, so it also works in a group chat.
                    let page = access::mention(&self.wiki, state, &bots, m.text("path"))?;
                    list.push(json!({"kind": "wiki", "path": page.at("path"), "label": page.at("label")}));
                    parts.push(js::string(page.at("text")));
                }
                Some("file") => {
                    if rules::is_group(chat) && !chat.extra.yes("projectChat") {
                        refuse!("Group chats take text only. Mention files in a chat with one bot.");
                    }
                    let asked = if m.has("path") { js::string(m.at("path")) } else { "undefined".to_owned() };
                    let real = bk_base::os::realpath(&asked).ok().filter(|real| std::fs::metadata(real).is_ok_and(|info| info.is_file()));
                    let Some(real) = real else {
                        let shown = if truthy(m.at("path")) { js::string(m.at("path")) } else { String::new() };
                        return Err(Error::new(format!("A mentioned file no longer exists: {}", last_part(&shown))));
                    };
                    // Only files inside the chat's own folders, wherever a link points.
                    if !places.iter().any(|root| inside(root, &real)) {
                        refuse!("Only files in this bot's workspace can be mentioned.");
                    }
                    let (path, name) =
                        (real.to_string_lossy().into_owned(), real.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default());
                    list.push(json!({"kind": "file", "path": path, "label": name}));
                    parts.push(format!("#{name} is a file at {path} (attached)."));
                }
                Some("task") => {
                    let Some(task) = found(tasks, m.at("id")).filter(|_| m.has("id")) else { refuse!("A mentioned task no longer exists.") };
                    let (list_item, part) = self.task(ws, state, &bots, task, member.is_some(), &denied)?;
                    list.push(list_item);
                    parts.push(part);
                }
                Some("board") => {
                    // An item from Today's Feed, Ideas or Goals that the person wants to talk about. Today
                    // is the person's own, so any chat may be told of an item, whichever bot posted it.
                    // The message keeps enough to show a card for it after the item itself is cleared.
                    let board = state.key("board").as_array().map_or(&[][..], Vec::as_slice);
                    let Some(item) = found(board, m.at("id")).filter(|_| m.has("id")) else { refuse!("A mentioned Today item no longer exists.") };
                    let from = name_of(state, item.at("botId"));
                    let links: Vec<&Value> = item.list("links").iter().filter(|link| link.at("url").is_string()).take(10).collect();
                    let mut out = Map::new();
                    out.insert("kind".into(), "board".into());
                    out.insert("id".into(), item.at("id").clone());
                    if let Some(title) = pick(item, "title") {
                        out.insert("label".into(), title);
                    }
                    if let Some(kind) = pick(item, "kind") {
                        out.insert("board".into(), kind);
                    }
                    if truthy(item.at("body")) {
                        out.insert("body".into(), js::head(&js::string(item.at("body")), 600).into());
                    }
                    if !links.is_empty() {
                        let shown: Vec<Value> = links
                            .iter()
                            .map(|link| {
                                let mut one = Map::new();
                                one.insert("url".into(), link.at("url").clone());
                                if truthy(link.at("title")) {
                                    one.insert("title".into(), link.at("title").clone());
                                }
                                Value::Object(one)
                            })
                            .collect();
                        out.insert("links".into(), Value::Array(shown));
                    }
                    list.push(Value::Object(out));
                    let kind = js::string(item.at("kind"));
                    let mut part = format!("#{} is an item from the person's Today page ({}", js::string(item.at("title")), board_name(&kind));
                    if truthy(item.at("category")) {
                        part += &format!(", {}", js::string(item.at("category")));
                    }
                    part += ")";
                    if let Some(from) = from.filter(|name| !name.is_empty()) {
                        part += &format!(", posted by {from}");
                    }
                    if truthy(item.at("source")) {
                        part += &format!(" from the routine “{}”", js::string(item.at("source")));
                    }
                    part += ".";
                    if truthy(item.at("body")) {
                        part += &format!("\n{}", js::string(item.at("body")));
                    }
                    if !links.is_empty() {
                        let shown: Vec<String> = links
                            .iter()
                            .map(|link| {
                                format!(
                                    "{}{}",
                                    if truthy(link.at("title")) { format!("{} ", js::string(link.at("title"))) } else { String::new() },
                                    js::string(link.at("url"))
                                )
                            })
                            .collect();
                        part += &format!("\nLinks: {}", shown.join("; "));
                    }
                    part += &format!("\nIts id is {}, for the board tools.", js::string(item.at("id")));
                    parts.push(part);
                }
                _ => refuse!("Unknown mention"),
            }
        }
        let context = if parts.is_empty() { String::new() } else { format!("\n\n[Records the person mentioned]\n{}", parts.join("\n\n")) };
        Ok(Mentioned { list, context })
    }
}

impl Mentions {
    /// A mentioned task: what the message keeps and what the model reads.
    fn task(&self, ws: &Workspace, state: &State, bots: &[&Bot], task: &Value, member: bool, denied: &dyn Fn(&str, &str) -> Error) -> Result<(Value, String)> {
        let is_epic = task.text("kind") == Some("epic");
        let tasks = state.docs(Docs::Tasks);
        let project = task.filled("projectId").and_then(|id| state.docs(Docs::Projects).iter().find(|project| project.text("id") == Some(id)));
        if let Some(project) = project
            && !bots.iter().all(|bot| rules::can_use_project(state, bot, project))
        {
            return Err(denied("project", &js::string(project.at("name"))));
        }
        let by = |key: &str| task.filled(key).and_then(|id| name_of(state, &Value::from(id)));
        let (assignee, orchestrator, reviewer) = (by("botId"), by("orchestratorBotId"), by("reviewerBotId"));
        let parent = task.filled("parentId").filter(|_| !member).and_then(|id| tasks.iter().find(|other| other.text("id") == Some(id)));
        let children: Vec<&Value> = if member {
            Vec::new()
        } else {
            tasks.iter().filter(|other| other.at("parentId") == task.at("id") && other.text("status") != Some("archived")).collect()
        };
        let progress = if !member && is_epic { self.outside.epic_progress(ws, state, task) } else { None };
        let title = js::string(task.at("title"));
        let list = json!({"kind": "task", "id": task.at("id"), "label": task.at("title"), "taskKind": if is_epic { "epic" } else { "task" }, "status": task.at("status")});
        let mut part = format!(
            "#{title} is a {} (id: {}).\nStatus: {} · Priority: {}",
            if is_epic { "Task Board Epic" } else { "Task Board task" },
            js::string(task.at("id")),
            js::string(task.at("status")),
            js::string(task.at("priority"))
        );
        if let Some(name) = assignee {
            part += &format!(" · Assignee: {name}");
        }
        if let Some(name) = orchestrator {
            part += &format!(" · Orchestrator: {name}");
        }
        if let Some(name) = reviewer {
            part += &format!(" · Active reviewer: {name}");
        }
        if let Some(project) = project {
            part += &format!("\nProject: {} (id: {})", js::string(project.at("name")), js::string(project.at("id")));
        }
        if let Some(parent) = parent {
            part += &format!(
                "\nParent {}: {} (id: {})",
                if parent.text("kind") == Some("epic") { "Epic" } else { "task" },
                js::string(parent.at("title")),
                js::string(parent.at("id"))
            );
        }
        if let Some(progress) = progress.filter(truthy) {
            part += &format!("\nProgress: {}/{} child tasks done", js::string(progress.at("done")), js::string(progress.at("total")));
        }
        if !children.is_empty() {
            let lines: Vec<String> = children
                .iter()
                .take(20)
                .map(|child| {
                    let who = if truthy(child.at("botId")) {
                        format!(", {}", name_of(state, child.at("botId")).unwrap_or_else(|| js::string(child.at("botId"))))
                    } else {
                        String::new()
                    };
                    format!("- {} (id: {}, {}{who})", js::string(child.at("title")), js::string(child.at("id")), js::string(child.at("status")))
                })
                .collect();
            part += &format!("\nChild tasks:\n{}", lines.join("\n"));
        }
        if truthy(task.at("body")) {
            part += &format!("\nDetails:\n{}", js::head(&js::string(task.at("body")), 4000));
        }
        if !member && !task.list("attachments").is_empty() {
            let shown: Vec<String> =
                task.list("attachments").iter().map(|file| format!("{} ({})", js::string(file.at("name")), js::string(file.at("path")))).collect();
            part += &format!("\nAttached files: {}", shown.join(", "));
        }
        if truthy(task.at("result")) {
            part += &format!("\nResult:\n{}", js::head(&js::string(task.at("result")), 1000));
        }
        if !member && truthy(task.at("problem")) {
            part += &format!("\nProblem:\n{}", js::head(&js::string(task.at("problem")), 800));
        }
        Ok((list, part))
    }
}

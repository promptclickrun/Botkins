//! Projects: workspaces with chats, Today panels and a to-do list (desktop/projects.mjs). A project
//! with a folder is a coding project too: its git changes are Project Changes.
//!
//! Everything here works on the state it is given, as a function: the state is held for a moment by
//! whoever calls, never across a wait. What happens afterwards (a check of access, the notes of a
//! removed project, git) is for the caller.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, uuid};
use bk_core::rules;
use bk_state::{Chat, Docs, State};

use crate::channel_work;
use crate::{
    git,
    others::Others,
    project_folders::{MAX_PROJECT_FOLDERS, changed_folders},
    util::{basename, delete, is_absolute, is_dir, null_error, options, resolve},
};

pub const MODES: [&str; 3] = ["default", "plan", "yolo"];
/// A project has one chat of its own ("project-chat-v1"): one conversation where the person picks
/// the agent, and its model, for each message. It is a group chat underneath.
pub const PROJECT_CHAT: &str = "project-chat-v1";
/// A project keeps a list of artifacts a person attached to it.
pub const PROJECT_ARTIFACTS: &str = "project-artifacts-v1";
pub const MAX_PROJECT_ARTIFACTS: usize = 200;
/// The calls a paired device needs before the capability means anything to it.
pub const PROJECT_ARTIFACT_CALLS: [&str; 3] = ["addProjectArtifact", "removeProjectArtifact", "projectArtifacts"];
const MAX_DIFF: usize = 400_000;
const MAX_TODOS: usize = 500;
pub const PROJECT_COLORS: [&str; 8] = ["coral", "amber", "green", "teal", "blue", "violet", "pink", "gray"];

/// Whether a chat has a turn under way.
pub type Busy<'a> = &'a dyn Fn(&str) -> bool;

fn todo_text(value: &Value) -> Result<String> {
    match value.as_str() {
        Some(text) if !js::trim(text).is_empty() && js::len(js::trim(text)) <= 500 => Ok(js::trim(text).to_owned()),
        _ => Err(Error::new("Use 1 to 500 characters for a to-do.")),
    }
}

fn description_field(value: &Value) -> Result<String> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) if js::len(text) <= 2000 => Ok(js::trim(text).to_owned()),
        _ => Err(Error::new("Use up to 2,000 characters for the description.")),
    }
}

/// A folder as the project keeps it: nothing for no folder, else its full path, which must exist.
pub fn folder_field(value: &Value) -> Result<Option<String>> {
    match value {
        Value::Null => return Ok(None),
        Value::String(text) if text.is_empty() => return Ok(None),
        _ => {}
    }
    match value.as_str() {
        Some(text) if is_absolute(text) && is_dir(text) => Ok(Some(resolve(text))),
        _ => Err(Error::new("Choose a folder for the project.")),
    }
}

// ── the shape of a saved project ────────────────────────────────────────────────────────────────

/// Brings a project saved before workspaces (`{id, name, path, lastUsed}`) up to the current shape.
pub fn migrate_project(project: &mut Value, now: i64) {
    if !project.is_object() {
        return;
    }
    if project.truthy("path") && !project.truthy("folder") {
        let path = project.at("path").clone();
        project.put("folder", path);
    }
    delete(project, "path");
    if project.at("description").is_null() {
        project.put("description", "");
    }
    if !project.at("todos").is_array() {
        project.put("todos", json!([]));
    }
    if project.at("lastUsed").is_null() {
        project.put("lastUsed", now);
    }
    if project.at("createdAt").is_null() {
        let last = project.at("lastUsed").clone();
        project.put("createdAt", last);
    }
    let paths: Vec<Value> = if project.at("folders").is_array() { project.list("folders").to_vec() } else { vec![project.at("folder").clone()] };
    let mut folders: Vec<String> = Vec::new();
    for path in paths.iter().filter_map(Value::as_str).filter(|path| is_absolute(path)) {
        let path = resolve(path);
        if !folders.contains(&path) {
            folders.push(path);
        }
    }
    folders.truncate(MAX_PROJECT_FOLDERS);
    project.put("folders", json!(folders));
    if !matches!(project.text("mode"), Some("plan" | "yolo")) {
        delete(project, "mode");
    }
    match folders.first() {
        Some(first) => project.put("folder", first.as_str()),
        None => delete(project, "folder"),
    }
    if project.at("artifacts").is_array() {
        let mut ids: Vec<&str> = Vec::new();
        for id in project.list("artifacts").iter().filter_map(Value::as_str) {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        ids.truncate(MAX_PROJECT_ARTIFACTS);
        let ids = json!(ids);
        project.put("artifacts", ids);
    }
    let has_artifacts = project.at("artifacts").as_array().is_some_and(|list| !list.is_empty());
    if !has_artifacts {
        delete(project, "artifacts");
    }
    migrate_coordinator(project);
}

/// Brings a saved project's coordinator and Brief to the current shape.
pub fn migrate_coordinator(project: &mut Value) {
    if !project.truthy("coordinator") && project.filled("coordinatorBotId").is_some() {
        let bot = project.at("coordinatorBotId").clone();
        project.put("coordinator", json!({ "botId": bot }));
    }
    delete(project, "coordinatorBotId");
    let coordinator = project.at("coordinator");
    if coordinator.truthy_value() && !(coordinator.is_object() && coordinator.at("botId").is_string()) {
        delete(project, "coordinator");
    }
    let brief = project.at("brief");
    if brief.truthy_value() && !(brief.is_object() && brief.at("text").is_string()) {
        delete(project, "brief");
    }
}

trait Truthy {
    fn truthy_value(&self) -> bool;
}
impl Truthy for Value {
    fn truthy_value(&self) -> bool {
        bk_base::json::truthy(self)
    }
}

// ── reading ─────────────────────────────────────────────────────────────────────────────────────

/// A project, or the sentence that says there is none.
pub fn get<'a>(state: &'a State, id: &str) -> Result<&'a Value> {
    state.doc(Docs::Projects, id).ok_or_else(|| Error::new("Unknown project"))
}

fn get_mut<'a>(state: &'a mut State, id: &str) -> Result<&'a mut Value> {
    state.doc_mut(Docs::Projects, id).ok_or_else(|| Error::new("Unknown project"))
}

/// The chats in a project.
pub fn chats_of<'a>(state: &'a State, project: &str) -> impl Iterator<Item = &'a Chat> {
    let project = project.to_owned();
    state.chats().iter().filter(move |chat| chat.project_id.as_deref() == Some(project.as_str()))
}

/// A project's folder, which must still exist. For Project Changes and Reveal. `folder` is the one
/// asked for, or null for the first.
pub fn folder_of(state: &State, id: &str, folder: &Value) -> Result<PathBuf> {
    let project = get(state, id)?;
    if project.filled("folder").is_none() {
        return Err(Error::new(format!("“{}” has no folder. Choose one in its Overview.", js::string(project.at("name")))));
    }
    let wanted = if folder.is_null() { project.at("folder").clone() } else { folder.clone() };
    if !project.list("folders").contains(&wanted) {
        return Err(Error::new("Choose a folder in this project."));
    }
    let Some(path) = wanted.as_str().filter(|path| is_dir(path)) else {
        return Err(Error::new(format!("This project's folder is missing: {}", js::string(&wanted))));
    };
    Ok(PathBuf::from(path))
}

// ── making and changing ─────────────────────────────────────────────────────────────────────────

/// Creates a project and gives its id.
pub fn create(state: &mut State, data: Option<&Value>, now: i64) -> Result<String> {
    let fields = options(data, "folder")?;
    let folder = folder_field(fields.at("folder"))?;
    let named = if fields.at("name").is_null() { Value::from(folder.as_deref().map(basename).unwrap_or_default()) } else { fields.at("name").clone() };
    let name = rules::text_field(&named, 60, "project name")?;
    let description = description_field(fields.at("description"))?;
    let mut project = Map::new();
    let id = uuid();
    project.insert("id".into(), id.clone().into());
    project.insert("name".into(), name.into());
    project.insert("description".into(), description.into());
    if let Some(color) = fields.text("color").filter(|color| PROJECT_COLORS.contains(color)) {
        project.insert("color".into(), color.into());
    }
    project.insert("folders".into(), json!(folder.iter().collect::<Vec<_>>()));
    if let Some(folder) = &folder {
        project.insert("folder".into(), folder.as_str().into());
    }
    project.insert("todos".into(), json!([]));
    project.insert("lastUsed".into(), now.into());
    project.insert("createdAt".into(), now.into());
    state.docs_mut(Docs::Projects).insert(0, Value::Object(project));
    Ok(id)
}

/// "Add folder…": a coding project for a folder, reusing the one already made for it.
pub fn add(state: &mut State, path: &Value, name: Option<&Value>, now: i64) -> Result<String> {
    let Some(folder) = folder_field(path)? else { return Err(Error::new("Choose a folder for the project.")) };
    if let Some(existing) = state.docs(Docs::Projects).iter().find(|project| project.text("folder") == Some(folder.as_str())) {
        return Ok(existing.text("id").unwrap_or_default().to_owned());
    }
    let named = match name {
        Some(name) if !name.is_null() => name.clone(),
        _ => Value::from(basename(&folder)),
    };
    create(state, Some(&json!({ "name": named, "folder": folder })), now)
}

/// Adds, removes or makes the first one of a project's folders. Gives the folders afterwards.
pub fn edit_folder(state: &mut State, busy: Busy, others: &Others, id: &str, action: &Value, path: &Value) -> Result<Value> {
    let project = get(state, id)?;
    let path = if action.as_str() == Some("add") { folder_field(path)?.map_or(Value::Null, Value::from) } else { path.clone() };
    if !bk_base::json::truthy(&path) {
        return Err(Error::new("Choose a folder for the project."));
    }
    let folders = changed_folders(project.list("folders"), action, &path)?;
    apply_folders(state, busy, others, id, folders)?;
    Ok(get(state, id)?.at("folders").clone())
}

/// Sets a project's folders and brings its chats along: the chats that worked in a folder that is
/// gone start their sessions again.
fn apply_folders(state: &mut State, busy: Busy, others: &Others, id: &str, folders: Vec<Value>) -> Result<()> {
    let project = get(state, id)?.clone();
    let chats: Vec<&Chat> = chats_of(state, id).collect();
    if chats.iter().any(|chat| busy(&chat.id)) {
        return Err(Error::new("Wait for this project's chats to finish before changing its folder."));
    }
    if !folders.is_empty() && chats.iter().any(|chat| rules::is_group(chat) && !chat.extra.yes("projectChat") && !chat.extra.truthy("topicChannel")) {
        return Err(Error::new("Group chats take text only. Move them before adding a folder."));
    }
    let first = folders.first().cloned();
    let ids: Vec<String> = chats.iter().map(|chat| chat.id.clone()).collect();
    for chat_id in ids {
        let Some(chat) = state.chat_mut(&chat_id) else { continue };
        let own = chat.extra.at("folder").clone();
        let before = if own.is_null() { project.at("folder").clone() } else { own.clone() };
        if !folders.contains(&own) || Some(&own) == first.as_ref() {
            chat.extra.shift_remove("folder");
        }
        let now_folder = match chat.extra.get("folder") {
            Some(held) if !held.is_null() => held.clone(),
            _ => first.clone().unwrap_or(Value::Null),
        };
        if before != now_folder && !(before.is_null() && now_folder.is_null()) {
            restart(chat, others);
        }
        if folders.is_empty() {
            chat.mode = Some("default".into());
        }
    }
    let project = get_mut(state, id)?;
    match folders.first() {
        Some(first) => {
            let first = first.clone();
            project.put("folders", Value::Array(folders));
            project.put("folder", first);
        }
        None => {
            project.put("folders", Value::Array(folders));
            delete(project, "folder");
        }
    }
    Ok(())
}

/// A chat's session starts again with what changed around it: its plan is left, its forks and its
/// members' sessions are told to begin anew.
pub fn restart(chat: &mut Chat, others: &Others) {
    (others.leave_plan)(chat);
    restart_forks(chat, others);
    if chat.established == Some(true) || !chat.messages.is_empty() {
        chat.extra.insert("restartSession".into(), true.into());
    }
    for key in ["members", "helpers"] {
        if let Some(Value::Object(sessions)) = chat.extra.get_mut(key) {
            for session in sessions.values_mut() {
                if session.truthy("established") {
                    session.put("restartSession", true);
                }
            }
        }
    }
}

fn restart_forks(chat: &mut Chat, others: &Others) {
    let Some(Value::Object(forks)) = chat.extra.get_mut("savedForks") else { return };
    for fork in forks.values_mut() {
        let Value::Object(map) = fork else { continue };
        let mut held = <Chat as bk_state::Doc>::from_map(std::mem::take(map));
        let had_messages = held.extra.at("messages").as_array().is_some_and(|list| !list.is_empty());
        restart(&mut held, others);
        // A fork's messages are part of its own document.
        if held.established == Some(true) || had_messages {
            held.extra.insert("restartSession".into(), true.into());
        }
        *fork = Value::Object(bk_state::Doc::to_map(&held));
    }
}

/// A legacy folder edit replaces (or removes) the first folder and keeps its siblings.
pub fn update(state: &mut State, busy: Busy, others: &Others, id: &str, patch: Option<&Value>) -> Result<()> {
    get(state, id)?;
    let patch = options(patch, "name")?;
    let mut next: Vec<(&str, Option<Value>)> = Vec::new();
    let mut folder: Option<Option<String>> = None;
    for (key, value) in patch {
        match key.as_str() {
            "name" => next.push(("name", Some(rules::text_field(value, 120, "project name")?.into()))),
            "description" => next.push(("description", Some(description_field(value)?.into()))),
            "color" => {
                if !value.is_null() && !value.as_str().is_some_and(|color| PROJECT_COLORS.contains(&color)) {
                    return Err(Error::new("Unknown project color"));
                }
                next.push(("color", Some(value.clone()).filter(|value| !value.is_null())));
            }
            "mode" => {
                let Some(mode) = value.as_str().filter(|mode| MODES.contains(mode)) else { return Err(Error::new("Use default, plan or yolo.")) };
                next.push(("mode", (mode != "default").then(|| mode.into())));
            }
            "folder" => folder = Some(folder_field(value)?),
            "shipBypassRules" => {
                let Some(flag) = value.as_bool() else { return Err(Error::new("Use true or false for shipBypassRules.")) };
                next.push(("shipBypassRules", flag.then_some(Value::Bool(true))));
            }
            _ => return Err(Error::new("Unknown project field")),
        }
    }
    if let Some(folder) = folder {
        let project = get(state, id)?;
        let rest = project.list("folders").iter().skip(1).filter(|held| Some(held.as_str().unwrap_or_default()) != folder.as_deref()).cloned();
        let folders: Vec<Value> = match &folder {
            Some(folder) => std::iter::once(Value::from(folder.as_str())).chain(rest).collect(),
            None => rest.collect(),
        };
        apply_folders(state, busy, others, id, folders)?;
    }
    let project = get_mut(state, id)?;
    for (key, value) in next {
        match value {
            Some(value) => project.put(key, value),
            None => delete(project, key),
        }
    }
    Ok(())
}

pub fn rename(state: &mut State, busy: Busy, others: &Others, id: &str, name: &Value) -> Result<()> {
    update(state, busy, others, id, Some(&json!({ "name": name })))
}

/// Takes a project away. Its chats stay, as ordinary ones. What is kept for it elsewhere (its
/// notes, the access of outside agents) is for the caller.
pub fn remove(state: &mut State, busy: Busy, others: &Others, id: &str) -> Result<()> {
    get(state, id)?;
    if chats_of(state, id).any(|chat| busy(&chat.id)) {
        return Err(Error::new("Wait for this project's chats to finish."));
    }
    state.docs_mut(Docs::Projects).retain(|project| project.text("id") != Some(id));
    let chat_ids: Vec<String> = chats_of(state, id).map(|chat| chat.id.clone()).collect();
    for chat_id in chat_ids {
        let Some(chat) = state.chat_mut(&chat_id) else { continue };
        // The project's own chat stays, as an ordinary chat of its agents.
        if chat.extra.truthy("projectChat") {
            chat.extra.shift_remove("projectChat");
            chat.extra.shift_remove("lastAgent");
        }
        restart(chat, others);
        chat.extra.shift_remove("folder");
        chat.project_id = None;
        chat.mode = Some("default".into());
    }
    for panel in state.docs_mut(Docs::Panels) {
        if panel.text("projectId") == Some(id) {
            delete(panel, "projectId");
        }
    }
    for task in state.docs_mut(Docs::Tasks) {
        if task.text("projectId") == Some(id) {
            delete(task, "projectId");
        }
    }
    others.board.forget_project(state, id);
    let bots: Vec<String> = state.bots().iter().filter(|bot| bot.extra.at("access").at("projects").is_array()).map(|bot| bot.id.clone()).collect();
    for bot_id in bots {
        if let Some(bot) = state.bot_mut(&bot_id)
            && let Some(Value::Object(access)) = bot.extra.get_mut("access")
        {
            let kept: Vec<Value> = access.list("projects").iter().filter(|held| held.as_str() != Some(id)).cloned().collect();
            access.insert("projects".into(), Value::Array(kept));
        }
    }
    Ok(())
}

// ── artifacts ───────────────────────────────────────────────────────────────────────────────────

/// The ids on a project's list whose artifact is still in the index. Reads no file.
pub fn attached(project: &Value, others: &Others) -> Vec<String> {
    project.texts("artifacts").into_iter().filter(|id| others.artifacts.indexed(id)).map(str::to_owned).collect()
}

fn artifact_ids(project: &Value) -> Vec<String> {
    project.texts("artifacts").into_iter().map(str::to_owned).collect()
}

/// Attaches an artifact to a project: a list on the project, newest first. It changes nothing
/// about the artifact and gives a bot nothing new. One that is already there moves to the front.
/// Gives the project's list as it is afterwards. When `silent` is true (auto-attaching while
/// messages are being indexed), nothing is refused: the list is left as it is.
pub fn add_artifact(state: &mut State, others: &Others, project_id: &str, artifact_id: &Value, silent: bool, dedupe_path: bool) -> Result<Vec<String>> {
    let project = if silent {
        match state.docs(Docs::Projects).iter().find(|project| project.text("id") == Some(project_id)) {
            Some(project) => project.clone(),
            None => return Ok(Vec::new()),
        }
    } else {
        get(state, project_id)?.clone()
    };
    let found = artifact_id.as_str().and_then(|id| others.artifacts.entry(state, id));
    let Some(found) = found else {
        if silent {
            return Ok(artifact_ids(&project));
        }
        return Err(Error::new("This artifact no longer exists."));
    };
    let id = found.text("id").unwrap_or_default().to_owned();
    let same_path: HashSet<String> = match found.filled("path") {
        Some(path) if dedupe_path => others.artifacts.with_path(path).into_iter().collect(),
        _ => HashSet::new(),
    };
    let rest: Vec<String> = attached(&project, others).into_iter().filter(|other| *other != id && !same_path.contains(other)).collect();
    if rest.len() >= MAX_PROJECT_ARTIFACTS {
        if silent {
            return Ok(artifact_ids(&project));
        }
        return Err(Error::new(format!("A project holds up to {MAX_PROJECT_ARTIFACTS} artifacts. Remove one first.")));
    }
    let held = artifact_ids(&project);
    if held.first() == Some(&id) && held.len() == rest.len() + 1 {
        return Ok(held);
    }
    let list: Vec<String> = std::iter::once(id).chain(rest).collect();
    get_mut(state, project_id)?.put("artifacts", json!(list));
    Ok(list)
}

/// Takes an artifact off a project. One that is not attached is no error. Gives the list afterwards.
pub fn remove_artifact(state: &mut State, others: &Others, project_id: &str, artifact_id: &Value) -> Result<Vec<String>> {
    let project = get(state, project_id)?;
    let before = project.list("artifacts").len();
    let rest: Vec<String> = attached(project, others).into_iter().filter(|id| artifact_id.as_str() != Some(id.as_str())).collect();
    if rest.len() != before {
        let project = get_mut(state, project_id)?;
        if rest.is_empty() {
            delete(project, "artifacts");
        } else {
            project.put("artifacts", json!(rest));
        }
    }
    Ok(rest)
}

/// A project's artifacts as they are now, newest attached first: `{ items }`. One whose file or bot
/// is gone drops out, and the stored list is cleaned of it.
pub fn artifacts(state: &mut State, others: &Others, project_id: &str) -> Result<Value> {
    let project = get(state, project_id)?;
    let before = project.list("artifacts").len();
    let items: Vec<Value> = project.texts("artifacts").into_iter().filter_map(|id| others.artifacts.entry(state, id)).collect();
    if items.len() != before {
        let ids: Vec<Value> = items.iter().map(|item| item.at("id").clone()).collect();
        let project = get_mut(state, project_id)?;
        if ids.is_empty() {
            delete(project, "artifacts");
        } else {
            project.put("artifacts", Value::Array(ids));
        }
    }
    Ok(json!({ "items": items }))
}

/// The projects as a window sees them: an artifact that is gone is not on a project's list.
pub fn listed(state: &State, others: &Others) -> Value {
    let all = state.docs(Docs::Projects);
    if !all.iter().any(|project| project.at("artifacts").truthy_value()) {
        return Value::Array(all.to_vec());
    }
    Value::Array(
        all.iter()
            .map(|project| {
                if !project.at("artifacts").truthy_value() {
                    return project.clone();
                }
                let mut rest = project.clone();
                delete(&mut rest, "artifacts");
                let still: Vec<&str> = project.texts("artifacts").into_iter().filter(|id| others.artifacts.indexed(id)).collect();
                if !still.is_empty() {
                    rest.put("artifacts", json!(still));
                }
                rest
            })
            .collect(),
    )
}

// ── a project's chats ───────────────────────────────────────────────────────────────────────────

/// Adds a bot to a project chat's members, so it keeps its own session there. True when it was new.
pub fn add_project_member(chat: &mut Chat, bot_id: &str) -> bool {
    let bots = chat.bot_ids.get_or_insert_with(Vec::new);
    if !chat.extra.at("members").is_object() {
        chat.extra.insert("members".into(), json!({}));
    }
    if bots.iter().any(|held| held == bot_id) {
        return false;
    }
    bots.push(bot_id.to_owned());
    let members = chat.extra.object_mut("members");
    if !members.contains_key(bot_id) {
        members.insert(bot_id.to_owned(), json!({ "seen": 0, "established": false }));
    }
    true
}

/// A chat with one bot, as the app makes one.
pub fn new_chat(bot_id: &str, title: &str, now: i64) -> Chat {
    Chat { id: uuid(), bot_id: bot_id.into(), title: Some(title.into()), time: now, created_at: Some(now), established: Some(false), ..Chat::default() }
}

/// A chat with 2 to 6 bots (desktop/groups.mjs `createGroupChat`).
pub fn new_group_chat(state: &State, bot_ids: &[Value], title: Option<&str>, now: i64) -> Result<Chat> {
    let mut seen = HashSet::new();
    if !bot_ids.iter().all(|id| seen.insert(id)) {
        return Err(Error::new("Choose each bot once."));
    }
    if bot_ids.len() < 2 || bot_ids.len() > 6 {
        return Err(Error::new("A group chat holds 2 to 6 bots."));
    }
    let bots = bot_ids.iter().map(|id| rules::bot(state, id.as_str().unwrap_or("\u{0}"))).collect::<Result<Vec<_>>>()?;
    let names: Vec<&str> = bots.iter().map(|bot| bot.name.as_str()).collect();
    let named = title.map(js::trim).filter(|title| !title.is_empty()).map_or_else(|| names.join(", "), str::to_owned);
    let mut members = Map::new();
    for bot in &bots {
        members.insert(bot.id.clone(), json!({ "seen": 0, "established": false }));
    }
    let mut chat = Chat {
        id: uuid(),
        bot_id: bots[0].id.clone(),
        bot_ids: Some(bots.iter().map(|bot| bot.id.clone()).collect()),
        title: Some(js::head(&named, 120).to_owned()),
        time: now,
        created_at: Some(now),
        established: Some(false),
        ..Chat::default()
    };
    chat.extra.insert("members".into(), Value::Object(members));
    Ok(chat)
}

/// The project's own chat, made the first time it is asked for. `bot` is the agent it starts with.
/// Gives its id.
pub fn project_chat(state: &mut State, project_id: &str, bot: &Value, now: i64) -> Result<String> {
    let project = get(state, project_id)?.clone();
    // A channel that grew into this project keeps its own conversation.
    let found = channel_work::channel_chat(state, &project).map(|chat| (chat.id.clone(), chat.is_archived()));
    if let Some((id, archived)) = found {
        // A project's own chat stays in the lists: one archived (by an older window) comes back.
        if archived && let Some(chat) = state.chat_mut(&id) {
            chat.archived = None;
        }
        return Ok(id);
    }
    let coordinator = crate::coordinator::coordinator_bot_id(&project);
    let usable: Vec<&bk_state::Bot> = state.bots().iter().filter(|bot| bot.hidden != Some(true) && rules::can_use_project(state, bot, &project)).collect();
    let first = if bot.truthy_value() {
        rules::bot(state, bot.as_str().unwrap_or("\u{0}"))?
    } else {
        match usable.iter().find(|bot| Some(bot.id.as_str()) == coordinator.as_deref()).or(usable.first()) {
            Some(bot) => bot,
            None => return Err(Error::new("No bot can use this project yet. Give a bot access to it first.")),
        }
    };
    if let Some(refusal) = rules::project_refusal(state, first, Some(&project)) {
        return Err(Error::new(refusal));
    }
    let first_id = first.id.clone();
    let mut chat = Chat {
        id: uuid(),
        bot_id: first_id.clone(),
        bot_ids: Some(Vec::new()),
        title: project.text("name").map(str::to_owned),
        time: now,
        established: Some(false),
        mode: Some("default".into()),
        project_id: project.text("id").map(str::to_owned),
        ..Chat::default()
    };
    chat.extra.insert("projectChat".into(), true.into());
    chat.extra.insert("members".into(), json!({}));
    add_project_member(&mut chat, &first_id);
    let chat_id = chat.id.clone();
    state.add_chat(chat);
    get_mut(state, project_id)?.put("lastUsed", now);
    Ok(chat_id)
}

/// Hands a project chat's next message to an agent: checks it may use the project, and makes it a
/// member, with a session of its own, if it is new there.
pub fn project_agent(state: &mut State, chat_id: &str, bot_id: &str) -> Result<()> {
    let bot = rules::bot(state, bot_id)?;
    if bot.hidden == Some(true) {
        return Err(Error::new("Choose one of your bots."));
    }
    let project_id = state.chat(chat_id).and_then(|chat| chat.project_id.clone()).unwrap_or_default();
    let project = get(state, &project_id)?;
    if let Some(refusal) = rules::project_refusal(state, bot, Some(project)) {
        return Err(Error::new(refusal));
    }
    // Once a channel's bots were chosen, only those answer in it.
    if project.at("channel").at("botIds").as_array().is_some_and(|chosen| !chosen.iter().any(|id| id.as_str() == Some(bot_id))) {
        return Err(Error::new(format!("{} isn't in this channel. Add it under Members first.", bot.name)));
    }
    if let Some(chat) = state.chat_mut(chat_id) {
        add_project_member(chat, bot_id);
    }
    Ok(())
}

/// Points a chat at a project (or none) and sets how freely its bot may act there. `folder` is
/// nothing when it wasn't given, which keeps the chat's own when the project stays. Gives whether
/// the chat's project changed.
#[allow(clippy::too_many_arguments)]
pub fn set_chat_project(
    state: &mut State,
    busy: Busy,
    others: &Others,
    chat_id: &str,
    project_id: &Value,
    mode: Option<&Value>,
    folder: Option<&Value>,
    now: i64,
) -> Result<bool> {
    let chat = rules::chat(state, chat_id)?;
    if chat.extra.truthy("projectChat") {
        return Err(Error::new("A project's own chat stays in its project."));
    }
    if chat.extra.truthy("topicChannel") {
        return Err(Error::new("Channels stay separate from projects. Start a chat in the project instead."));
    }
    if busy(chat_id) {
        return Err(Error::new("Wait for the reply to finish before changing the project."));
    }
    let asked = bk_base::json::truthy(project_id);
    let project = if asked { Some(get(state, project_id.as_str().unwrap_or("\u{0}"))?.clone()) } else { None };
    let mode = match mode {
        Some(mode) if !mode.is_null() => mode.clone(),
        _ => json!(project.as_ref().and_then(|project| project.text("mode").filter(|mode| !mode.is_empty())).unwrap_or("default")),
    };
    let Some(mode) = mode.as_str().filter(|mode| MODES.contains(mode)).map(str::to_owned) else {
        return Err(Error::new("Use default, plan or yolo."));
    };
    let previous_id = chat.project_id.clone();
    let previous_mode = chat.mode.clone();
    let before = rules::folder_for(state, chat);
    let mut folder = folder.cloned();
    if let Some(project) = &project {
        let in_project_with_folder = project.filled("folder").is_some();
        if rules::is_group(chat) && !chat.extra.truthy("projectChat") && in_project_with_folder {
            return Err(Error::new("Group chats take text only and can't work in a project folder. Choose a project without a folder."));
        }
        // Every bot that answers here needs access to the project.
        for bot in rules::bots_of(state, chat)? {
            if let Some(refusal) = rules::project_refusal(state, bot, Some(project)) {
                return Err(Error::new(refusal));
            }
        }
        if folder.is_none() && project_id.as_str() == chat.project_id.as_deref() {
            folder = Some(chat.extra.at("folder").clone());
        }
        let folder = folder.unwrap_or(Value::Null);
        if bk_base::json::truthy(&folder) && !project.list("folders").contains(&folder) {
            return Err(Error::new("Choose a folder in this project."));
        }
        let changed_project = project_id.as_str() != previous_id.as_deref();
        if in_project_with_folder && changed_project {
            let probe = Chat { extra: json!({ "folder": folder }).as_object().cloned().unwrap_or_default(), ..Chat::default() };
            if rules::folder_in(Some(project), &probe).is_none() {
                let shown = if bk_base::json::truthy(&folder) { js::string(&folder) } else { project.text("folder").unwrap_or_default().to_owned() };
                return Err(Error::new(format!("This project's folder is missing: {shown}")));
            }
        }
        let keep_folder = bk_base::json::truthy(&folder) && folder.as_str() != project.text("folder");
        let to_default = project.filled("folder").is_none();
        let chat = state.chat_mut(chat_id).ok_or_else(|| Error::new("Unknown chat"))?;
        if keep_folder {
            chat.extra.insert("folder".into(), folder);
        } else {
            chat.extra.shift_remove("folder");
        }
        chat.project_id = project_id.as_str().map(str::to_owned);
        // Modes only apply in a folder.
        chat.mode = Some(if to_default { "default".to_owned() } else { mode });
        if let Some(project) = state.doc_mut(Docs::Projects, project_id.as_str().unwrap_or("\u{0}")) {
            project.put("lastUsed", now);
        }
    } else {
        let chat = state.chat_mut(chat_id).ok_or_else(|| Error::new("Unknown chat"))?;
        chat.extra.shift_remove("folder");
        chat.project_id = None;
        chat.mode = Some(mode);
    }
    let chat = rules::chat(state, chat_id)?;
    let after = rules::folder_for(state, chat);
    let changed = previous_id != chat.project_id;
    let (mode_now, plan_to_leave) = (chat.mode.clone(), previous_mode != chat.mode && chat.mode.as_deref() != Some("plan"));
    let chat = state.chat_mut(chat_id).ok_or_else(|| Error::new("Unknown chat"))?;
    if changed || before != after {
        restart(chat, others);
    } else if plan_to_leave && mode_now != previous_mode {
        (others.leave_plan)(chat);
    }
    Ok(changed)
}

/// A new chat in a project: one bot, or 2 to 6 for a group. Every bot needs access. Gives the chat's
/// id, and whether the access of outside agents has to be looked at again.
#[allow(clippy::too_many_arguments)]
pub fn start_chat(
    state: &mut State,
    busy: Busy,
    others: &Others,
    bot_ids: &Value,
    project_id: &Value,
    mode: Option<&Value>,
    folder: Option<&Value>,
    now: i64,
) -> Result<(String, bool)> {
    let Some(ids) = bot_ids.as_array().filter(|ids| !ids.is_empty()) else { return Err(Error::new("Choose a bot.")) };
    let project = get(state, project_id.as_str().unwrap_or("\u{0}"))?.clone();
    for id in ids {
        let bot = rules::bot(state, id.as_str().unwrap_or("\u{0}"))?;
        if let Some(refusal) = rules::project_refusal(state, bot, Some(&project)) {
            return Err(Error::new(refusal));
        }
    }
    let chat = if ids.len() > 1 {
        new_group_chat(state, ids, None, now)?
    } else {
        rules::bot(state, ids[0].as_str().unwrap_or("\u{0}"))?;
        new_chat(ids[0].as_str().unwrap_or_default(), "New chat", now)
    };
    let chat_id = chat.id.clone();
    state.add_chat(chat);
    match set_chat_project(state, busy, others, &chat_id, project_id, mode, folder, now) {
        Ok(changed) => Ok((chat_id, changed)),
        Err(error) => {
            state.remove_chat(&chat_id);
            Err(error)
        }
    }
}

// ── the to-do list ──────────────────────────────────────────────────────────────────────────────

fn todos_mut<'a>(state: &'a mut State, project_id: &str) -> Result<&'a mut Vec<Value>> {
    Ok(get_mut(state, project_id)?.list_mut("todos"))
}

fn todo_at(state: &State, project_id: &str, todo_id: &str) -> Result<Value> {
    get(state, project_id)?
        .list("todos")
        .iter()
        .find(|todo| todo.text("id") == Some(todo_id))
        .cloned()
        .ok_or_else(|| Error::new("This to-do no longer exists."))
}

/// Adds a to-do. Gives it.
pub fn add_todo(state: &mut State, others: &Others, project_id: &str, text: &Value, now: i64) -> Result<Value> {
    let project = get(state, project_id)?;
    if project.list("todos").len() >= MAX_TODOS {
        return Err(Error::new(format!("A project holds up to {MAX_TODOS} to-dos.")));
    }
    let todo = json!({ "id": uuid(), "text": todo_text(text)?, "done": false, "createdAt": now });
    todos_mut(state, project_id)?.push(todo.clone());
    others.board.sync_todo_task(state, project_id, &todo, "upsert");
    Ok(todo)
}

/// Changes a to-do's text or whether it is done. Gives it.
pub fn update_todo(state: &mut State, others: &Others, project_id: &str, todo_id: &str, patch: Option<&Value>, now: i64) -> Result<Value> {
    todo_at(state, project_id, todo_id)?;
    let patch = options(patch, "text")?;
    let todos = todos_mut(state, project_id)?;
    let Some(todo) = todos.iter_mut().find(|todo| todo.text("id") == Some(todo_id)) else { return Err(Error::new("This to-do no longer exists.")) };
    if let Some(text) = patch.get("text") {
        todo.put("text", todo_text(text)?);
    }
    if let Some(done) = patch.get("done") {
        let Some(done) = done.as_bool() else { return Err(Error::new("Invalid to-do state")) };
        if done && !todo.yes("done") {
            todo.put("doneAt", now);
        }
        if !done {
            delete(todo, "doneAt");
        }
        todo.put("done", done);
    }
    let todo = todo.clone();
    others.board.sync_todo_task(state, project_id, &todo, "upsert");
    Ok(todo)
}

pub fn delete_todo(state: &mut State, others: &Others, project_id: &str, todo_id: &str) -> Result<()> {
    let target = todo_at(state, project_id, todo_id)?;
    todos_mut(state, project_id)?.retain(|todo| todo.text("id") != Some(todo_id));
    others.board.sync_todo_task(state, project_id, &target, "delete");
    Ok(())
}

/// Moves a to-do one place up (-1) or down (1).
pub fn move_todo(state: &mut State, project_id: &str, todo_id: &str, delta: &Value) -> Result<()> {
    let todos = todos_mut(state, project_id)?;
    let Some(at) = todos.iter().position(|todo| todo.text("id") == Some(todo_id)) else { return Err(Error::new("This to-do no longer exists.")) };
    let step = match delta.as_f64() {
        Some(-1.0) => -1i64,
        Some(1.0) => 1,
        _ => return Err(Error::new("Move a to-do up or down by one.")),
    };
    let to = i64::try_from(at).unwrap_or(0) + step;
    let Ok(to) = usize::try_from(to) else { return Ok(()) };
    if to >= todos.len() {
        return Ok(());
    }
    todos.swap(at, to);
    Ok(())
}

// ── what a bot is told ──────────────────────────────────────────────────────────────────────────

/// What a bot in this chat knows about its project, for the system message. Nothing outside a project.
pub fn context(state: &State, chat: &Chat, bot: &bk_state::Bot, member: bool) -> String {
    let Some(project) = rules::project_of(state, chat) else { return String::new() };
    if !rules::can_use_project(state, bot, project) {
        return String::new();
    }
    let working = if member { None } else { rules::folder_for(state, chat) };
    let working_text = working.as_ref().map(|path| path.to_string_lossy().into_owned());
    let mut out = format!("\n\nThis chat belongs to the project “{}”.", js::string(project.at("name")));
    if let Some(description) = project.filled("description") {
        out.push_str("\nProject description: ");
        out.push_str(description);
    }
    // No counts here: this text opens the session, and the to-do list changes during it.
    out.push_str("\nThe project keeps a to-do list. Use todo_list, todo_add and todo_update to read and keep it, and project_info for its details.");
    if let Some(working) = &working_text {
        out.push_str(&format!("\nIts folder is {working}."));
    }
    if !member {
        for folder in project.texts("folders").into_iter().filter(|folder| Some(*folder) != working_text.as_deref()) {
            out.push_str(&format!("\nOther project folder: {} ({folder})", basename(folder)));
        }
    }
    out
}

/// A project as `project_info` tells it.
pub fn info(state: &State, project: &Value, chat: Option<&Chat>, member: bool) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), project.at("id").clone());
    out.insert("name".into(), project.at("name").clone());
    out.insert("description".into(), project.filled("description").unwrap_or_default().into());
    if !member {
        let folder = match chat {
            Some(chat) => rules::folder_for(state, chat).map_or(Value::Null, |path| path.to_string_lossy().into_owned().into()),
            None => project.at("folder").clone(),
        };
        out.insert("folder".into(), if folder.is_null() { Value::Null } else { folder });
        if project.list("folders").len() > 1 {
            out.insert("folders".into(), project.at("folders").clone());
        }
    }
    let todos = project.list("todos");
    let done = todos.iter().filter(|todo| todo.truthy("done")).count();
    out.insert("todos".into(), json!({ "open": todos.len() - done, "done": done }));
    if project.truthy("coordinator") {
        let name =
            state.bots().iter().find(|bot| Some(bot.id.as_str()) == project.at("coordinator").text("botId")).map_or(Value::Null, |bot| bot.name.clone().into());
        out.insert("coordinator".into(), name);
    }
    if let Some(brief) = project.at("brief").filled("text") {
        out.insert("brief".into(), brief.into());
    }
    let goals = project.list("goals");
    if !goals.is_empty() {
        let goals: Vec<Value> = goals
            .iter()
            .map(|goal| Value::Object(["text", "done"].into_iter().filter_map(|key| Some((key.to_owned(), goal.as_object()?.get(key)?.clone()))).collect()))
            .collect();
        out.insert("goals".into(), Value::Array(goals));
    }
    let repo = project.at("repo");
    if repo.is_object() && !member {
        let state = Some(repo.at("state")).filter(|state| !state.is_null()).cloned().unwrap_or_else(|| "waiting".into());
        out.insert("repository".into(), json!({ "name": repo.at("repository"), "base": repo.at("base"), "state": state }));
    }
    Value::Object(out)
}

// ── Project Changes ─────────────────────────────────────────────────────────────────────────────

/// What a project's folder has changed (`git status` and `git diff --numstat`).
pub async fn read_changes(path: &Path) -> Result<Value> {
    let top = git::git(path, &git::words(["rev-parse", "--show-toplevel"]), true, false).await?;
    let root = top.as_deref().map(js::trim).unwrap_or_default().to_owned();
    if root.is_empty() {
        return Ok(json!({ "repo": false, "files": [] }));
    }
    let root_path = PathBuf::from(&root);
    let porcelain = git::git_out(&root_path, &git::words(["status", "--porcelain=v1", "-b", "-z", "--untracked-files=all"])).await?;
    let status = git::parse_status(&porcelain);
    let mut counts: indexmap::IndexMap<String, (i64, i64)> = indexmap::IndexMap::new();
    for args in [
        git::words(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z"]),
        git::words(["diff", "--no-ext-diff", "--no-textconv", "--cached", "--numstat", "-z"]),
    ] {
        let out = git::git(&root_path, &args, true, false).await?.unwrap_or_default();
        for file in git::parse_numstat(&out, false) {
            let count = counts.entry(file.path).or_insert((0, 0));
            count.0 += file.added;
            count.1 += file.removed;
        }
    }
    // New files aren't in `git diff`; count their lines (the first 200). They are read here, not by
    // a git process for each: a checkout full of new files once cost the host hundreds of forks a call.
    let fresh: Vec<String> = git::status_files(&status)
        .iter()
        .filter(|file| file.text("kind") == Some("untracked") && !counts.contains_key(file.text("path").unwrap_or_default()))
        .take(200)
        .filter_map(|file| file.text("path").map(str::to_owned))
        .collect();
    let found = {
        let root_path = root_path.clone();
        tokio::task::spawn_blocking(move || {
            fresh.into_iter().filter_map(|path| git::new_file_lines(&root_path.join(&path)).map(|added| (path, added))).collect::<Vec<_>>()
        })
        .await
        .map_err(|error| Error::system(error.to_string()))?
    };
    for (path, added) in found {
        counts.insert(path, (added, 0));
    }
    let (mut added, mut removed) = (0i64, 0i64);
    let files: Vec<Value> = git::status_files(&status)
        .iter()
        .map(|file| {
            let (plus, minus) = counts.get(file.text("path").unwrap_or_default()).copied().unwrap_or((0, 0));
            added += plus;
            removed += minus;
            let mut out = file.as_object().cloned().unwrap_or_default();
            out.insert("added".into(), plus.into());
            out.insert("removed".into(), minus.into());
            Value::Object(out)
        })
        .collect();
    Ok(json!({
        "repo": true,
        "root": root,
        "branch": status.at("branch"),
        "upstream": status.at("upstream"),
        "ahead": status.at("ahead"),
        "behind": status.at("behind"),
        "files": files,
        "added": added,
        "removed": removed,
    }))
}

/// One file's diff against HEAD: `{ text, truncated }`.
pub async fn read_diff(path: &Path, file: &Value) -> Result<Value> {
    let top = git::git_out(path, &git::words(["rev-parse", "--show-toplevel"])).await?;
    let root = PathBuf::from(js::trim(&top));
    let invalid = || Error::new("Invalid file");
    let file = file.as_str().filter(|file| !file.is_empty() && !is_absolute(file) && !file.split(['\\', '/']).any(|part| part == "..")).ok_or_else(invalid)?;
    // Paths come from git status, relative to the repository. Symbolic links may not lead outside it.
    let base = bk_base::os::realpath(&root).map_err(|error| Error::system(error.to_string()))?;
    let target = git::lexical(&base.join(file));
    let real = if target.exists() {
        bk_base::os::realpath(&target).map_err(|error| Error::system(error.to_string()))?
    } else {
        let parent = target.parent().filter(|parent| parent.exists()).unwrap_or(&base);
        bk_base::os::realpath(parent).map_err(|error| Error::system(error.to_string()))?.join(target.file_name().unwrap_or_default())
    };
    if !crate::util::within(&target, &base) || !crate::util::within(&real, &base) {
        return Err(invalid());
    }
    let mut args = git::words(["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--"]);
    args.push(file.to_owned());
    let mut text = git::git(&root, &args, true, false).await?.unwrap_or_default();
    if text.is_empty() && target.exists() && real.is_file() {
        let mut args = git::words(["diff", "--no-ext-diff", "--no-textconv", "--no-index", "--", git::DEV_NULL]);
        args.push(file.to_owned());
        text = git::git(&root, &args, true, true).await?.unwrap_or_default();
    }
    Ok(if js::len(&text) > MAX_DIFF { json!({ "text": js::head(&text, MAX_DIFF), "truncated": true }) } else { json!({ "text": text, "truncated": false }) })
}

/// Stages everything in the project's folder and commits it. The person confirms this in the app.
/// Gives the short id of the commit.
pub async fn commit(path: &Path, message: &Value) -> Result<String> {
    let text = rules::text_field(message, 2000, "commit message")?;
    // Only the project's folder is staged. Hooks don't run.
    git::git_out(path, &git::words(["add", "-A", "--", "."])).await?;
    git::git_out(path, &["commit".into(), "--no-verify".into(), "-m".into(), text]).await?;
    Ok(js::trim(&git::git_out(path, &git::words(["rev-parse", "--short", "HEAD"])).await?).to_owned())
}

/// The error JavaScript gives when a call is made with null where an object was expected.
pub fn null_arg(field: &str) -> Error {
    null_error(field)
}

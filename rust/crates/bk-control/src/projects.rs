//! Projects, jobs, to-dos, working notes, artifacts and a chat's files (`control-projects.mjs`).
//!
//! Each call is thin: it finds a project, a to-do, a job or a bot by the name a person typed, and hands the work to the app's own
//! call, which checks what it is given. Three of them have a rule of their own:
//!  - A project's folder is chosen with the app's own folder check (`listFolders`): the home folder of the service's user, or a
//!    plugged-in disk. There is no second check here.
//!  - `projects.commit` makes a git commit in the project's folder, so it takes the list of files that the caller was shown and
//!    refuses when the changes are not those files any more.
//!  - `projects.chat` and `jobs.start` open a chat or a job in YOLO mode only when the caller marks that it agreed.
//!
//! The tasks of the board and a task's pipeline are in [`crate::tasks`].

use std::path::Path;

use bk_base::{Json, JsonMut, Map, Result, Value, js, json};
use bk_projects::notes::{self, Facts, Notes};
use bk_state::Docs;

use crate::{
    api::{Api, Req, bad, coded, text, truth, when, when_set},
    chat::sent_from,
    lookup::{bot, pick},
};

const MODES: [&str; 3] = ["default", "plan", "yolo"];
const NOTE_KINDS: [&str; 4] = ["finding", "decision", "blocker", "handoff"];
const COLORS: [&str; 8] = ["coral", "amber", "green", "teal", "blue", "violet", "pink", "gray"];

/// The mark of a caller that showed the person what happens and got their yes.
fn person_agreed(mark: &Value) -> bool {
    mark.is_object() && mark.at("agreed") == &json!(true)
}

fn one_of(list: &[&str], value: &Value, what: &str) -> Result<String> {
    match value.as_str().filter(|word| list.contains(word)) {
        Some(word) => Ok(word.to_owned()),
        None => Err(bad(format!("{what} is one of {}.", list.join(", ")))),
    }
}

fn projects(req: &Req) -> Vec<Value> {
    match req.shown("projects") {
        Some(Value::Array(list)) => list,
        _ => req.ws.read().docs(Docs::Projects).to_vec(),
    }
}

fn project(req: &Req, reference: &Value) -> Result<Value> {
    pick(&projects(req), reference, "project", "botkins projects list", &crate::lookup::name_of, false, 200).cloned()
}

fn named(project: &Value) -> Value {
    json!({"id": project.at("id"), "name": project.at("name")})
}

fn todos_of(project: &Value) -> Vec<Value> {
    project.list("todos").to_vec()
}

fn project_view(req: &Req, p: &Value) -> Value {
    let todos = todos_of(p);
    let open = todos.iter().filter(|todo| !truth(todo.at("done"))).count();
    let chats = req.ws.read().chats().iter().filter(|chat| chat.project_id.as_deref() == p.text("id")).count();
    let mut map = Map::new();
    map.insert("id".into(), p.at("id").clone());
    map.insert("name".into(), p.at("name").clone());
    map.insert("description".into(), if p.at("description").is_null() { json!("") } else { p.at("description").clone() });
    map.insert("color".into(), if p.at("color").is_null() { Value::Null } else { p.at("color").clone() });
    map.insert("folder".into(), if p.at("folder").is_null() { Value::Null } else { p.at("folder").clone() });
    if let Some(folders) = p.get("folders") {
        map.insert("folders".into(), folders.clone());
    }
    if truth(p.at("mode")) {
        map.insert("mode".into(), p.at("mode").clone());
    }
    if truth(p.at("shipBypassRules")) {
        map.insert("shipBypassRules".into(), json!(true));
    }
    if p.text("folder").is_some_and(|folder| !folder.is_empty() && !Path::new(folder).exists()) {
        map.insert("folderMissing".into(), json!(true));
    }
    map.insert("todos".into(), json!({"open": open, "done": todos.len() - open}));
    map.insert("artifacts".into(), json!(p.list("artifacts").len()));
    map.insert("chats".into(), json!(chats));
    map.insert("createdAt".into(), when(p.at("createdAt")));
    map.insert("lastUsed".into(), when(p.at("lastUsed")));
    Value::Object(map)
}

fn todo_view(todo: &Value, index: usize) -> Value {
    let mut map = Map::new();
    map.insert("id".into(), todo.at("id").clone());
    map.insert("position".into(), json!(index + 1));
    map.insert("text".into(), todo.at("text").clone());
    map.insert("done".into(), todo.at("done").clone());
    map.insert("createdAt".into(), when(todo.at("createdAt")));
    if truth(todo.at("doneAt")) {
        map.insert("doneAt".into(), when(todo.at("doneAt")));
    }
    Value::Object(map)
}

/// A to-do by its id, its words, the start of its id or words, or its place in the list (1 is the first).
fn todo(p: &Value, reference: &Value) -> Result<Value> {
    let todos: Vec<Value> = todos_of(p).iter().enumerate().map(|(index, todo)| todo_view(todo, index)).collect();
    let number = match reference {
        Value::Number(_) => Some(js::string(reference)),
        Value::String(words) => {
            let words = js::trim(words);
            let digits = !words.is_empty() && words.len() <= 4 && words.chars().all(|c| c.is_ascii_digit()) && !words.starts_with('0');
            digits.then(|| words.to_owned())
        }
        _ => None,
    };
    if let Some(number) = number {
        // A to-do whose words are that number is that one: words come before places.
        let same: Vec<&Value> = todos.iter().filter(|entry| entry.text("text") == Some(number.as_str())).collect();
        if same.len() == 1 {
            return Ok(same[0].clone());
        }
        if same.is_empty() {
            let place = js::parse_number(&number) - 1.0;
            if place.fract() == 0.0 && place >= 0.0 && (place as usize) < todos.len() {
                return Ok(todos[place as usize].clone());
            }
            return Err(coded("NOT_FOUND", format!("The project {} has no to-do number {number}.", js::string(p.at("name")))));
        }
    }
    pick(&todos, reference, "to-do", "botkins todos list <project>", &|entry| js::string(entry.at("text")), false, 200).cloned()
}

fn todos_view(p: &Value) -> Value {
    json!({"project": named(p), "todos": todos_of(p).iter().enumerate().map(|(index, todo)| todo_view(todo, index)).collect::<Vec<_>>()})
}

fn bot_name(req: &Req, id: &Value) -> Value {
    crate::lookup::bots(&req.ws).iter().find(|entry| entry.at("id") == id).map_or(Value::Null, |entry| entry.at("name").clone())
}

fn job_chats(req: &Req) -> Vec<Value> {
    req.ws.read().chats().iter().map(|chat| serde_json::to_value(chat).unwrap_or(Value::Null)).filter(|chat| truth(chat.at("job"))).collect()
}

fn job_view(req: &Req, chat: &Value) -> Value {
    let job = chat.at("job");
    let mut map = Map::new();
    map.insert("id".into(), chat.at("id").clone());
    map.insert("title".into(), chat.at("title").clone());
    map.insert("bot".into(), bot_name(req, chat.at("botId")));
    map.insert("where".into(), job.at("where").clone());
    map.insert("state".into(), job.at("state").clone());
    map.insert("working".into(), json!(req.ws.active.has(chat.text("id").unwrap_or(""))));
    if truth(job.at("branch")) {
        map.insert("branch".into(), job.at("branch").clone());
        map.insert("base".into(), job.at("base").clone());
    }
    for key in ["setup", "setupError", "mergedSha"] {
        if let Some(value) = when_set(job.at(key)) {
            map.insert(key.into(), value);
        }
    }
    map.insert("createdAt".into(), when(job.at("createdAt")));
    Value::Object(map)
}

/// A job by its chat's id (6 characters at least) or its title.
fn job_chat(req: &Req, reference: &Value) -> Result<Value> {
    pick(&job_chats(req), reference, "job", "botkins jobs list <project>", &|chat| js::string(chat.at("title")), false, 200).cloned()
}

fn need_folder(p: &Value) -> Result<()> {
    if truth(p.at("folder")) {
        return Ok(());
    }
    Err(coded("NO_FOLDER", format!("The project {} has no folder. Give it one with `botkins projects edit` (--folder).", js::string(p.at("name")))))
}

/// What `git status` says of the project's folder, with which files a commit would take.
async fn changes_of(req: &Req, p: &Value, folder: Option<&Value>) -> Result<Value> {
    need_folder(p)?;
    let folder = folder.filter(|folder| !folder.is_null()).cloned().unwrap_or_else(|| p.at("folder").clone());
    let changes = req.handler("projectChanges", vec![p.at("id").clone(), folder.clone()]).await?;
    if !truth(changes.at("repo")) {
        return Ok(json!({"project": named(p), "folder": folder, "repo": false, "files": []}));
    }
    let real = |path: &str| bk_base::os::realpath(path).map_err(|error| bk_base::Error::new(error.to_string()));
    let root = real(changes.text("root").unwrap_or(""))?;
    let there = real(folder.as_str().unwrap_or(""))?;
    let inside = there.strip_prefix(&root).map(|rest| rest.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")).unwrap_or_default();
    let files: Vec<Value> = changes
        .list("files")
        .iter()
        .map(|file| {
            let mut file = file.clone();
            let commit = truth(file.at("staged")) || inside.is_empty() || file.text("path").unwrap_or("").starts_with(&format!("{inside}/"));
            file.put("commit", json!(commit));
            file
        })
        .collect();
    let mut map = Map::new();
    map.insert("project".into(), named(p));
    map.insert("folder".into(), folder);
    if let Some(more) = changes.as_object() {
        map.extend(more.clone());
    }
    map.insert("files".into(), Value::Array(files));
    Ok(Value::Object(map))
}

/// The bots a call names, each once, in the order first named.
fn bots_named(req: &Req, options: &Value) -> Result<Vec<Value>> {
    let refs = options.at("bots").as_array().cloned().unwrap_or_default();
    if refs.is_empty() {
        return Err(bad("Give at least one bot."));
    }
    let mut found: Vec<Value> = Vec::new();
    for reference in &refs {
        let entry = bot(&req.ws, reference)?;
        match found.iter().position(|seen| seen.at("id") == entry.at("id")) {
            Some(at) => found[at] = entry,
            None => found.push(entry),
        }
    }
    Ok(found)
}

/// The agent identity this command line would send as: a project thread or job cannot carry one on this host, so it is refused
/// rather than started as the owner.
fn no_identity(req: &Req, options: &Value) -> Result<()> {
    if sent_from(req, options)?.is_some() {
        return Err(coded(
            "UNSUPPORTED",
            "This host can't carry an agent identity into a project thread or job yet. Nothing was started. Use --no-identity to start it as yourself.",
        ));
    }
    Ok(())
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    project_calls(api);
    change_calls(api);
    chat_calls(api);
    job_calls(api);
    todo_calls(api);
    note_calls(api);
    add_files(api);
}

fn project_calls(api: &mut Api) {
    api.now("projects.list", |req| Ok(Value::Array(projects(req).iter().map(|p| project_view(req, p)).collect())));
    // One project, with its to-do list.
    api.now("projects.get", |req| {
        let found = project(req, req.arg(0))?;
        let mut shown = project_view(req, &found);
        if let Some(map) = shown.as_object_mut() {
            map.insert("todoItems".into(), Value::Array(todos_of(&found).iter().enumerate().map(|(index, todo)| todo_view(todo, index)).collect()));
        }
        Ok(shown)
    });
    // A new project: `{ name?, description?, color?, folder? }`. With a folder it is the app's "add folder".
    api.add("projects.add", |req| async move {
        let data = req.options(0).clone();
        if !data.is_object() {
            return Err(bad("Give the project's name or folder."));
        }
        let mut extra = Map::new();
        for key in ["name", "description", "color"] {
            if let Some(value) = data.get(key) {
                extra.insert(key.into(), value.clone());
            }
        }
        // (The app's own create leaves an unknown color out without a word; here it is said.)
        if extra.get("color").is_some_and(|color| !color.as_str().is_some_and(|color| COLORS.contains(&color))) {
            return Err(bad(format!("A color is one of {}.", COLORS.join(", "))));
        }
        if data.at("folder").is_null() {
            if !extra.contains_key("name") {
                return Err(bad("Give the project a name, or a folder."));
            }
            let id = req.handler("createProject", vec![Value::Object(extra)]).await?;
            let mut shown = project_view(&req, &project(&req, &id)?);
            shown.put("created", json!(true));
            return Ok(shown);
        }
        let before: Vec<Value> = projects(&req).iter().map(|p| p.at("id").clone()).collect();
        // The app's own call checks the folder (its home folder rule) and reuses the project that has it.
        let id = req.handler("addProjectFolder", vec![json!(text(data.at("folder"), 4000, "a folder's full path")?)]).await?;
        let created = !before.contains(&id);
        if !extra.is_empty() {
            if !created {
                return Err(coded(
                    "EXISTS",
                    format!("The project {} has this folder already. Change it with `botkins projects edit`.", js::string(project(&req, &id)?.at("name"))),
                ));
            }
            if let Err(error) = req.handler("updateProject", vec![id.clone(), Value::Object(extra)]).await {
                // A project that was made for this call and is not as it was asked for is not kept.
                req.handler("removeProject", vec![id.clone()]).await?;
                return Err(error);
            }
        }
        let mut shown = project_view(&req, &project(&req, &id)?);
        shown.put("created", json!(created));
        Ok(shown)
    });
    api.add("projects.rename", |req| async move {
        let found = project(&req, req.arg(0))?;
        req.handler("renameProject", vec![found.at("id").clone(), req.arg(1).clone()]).await?;
        Ok(project_view(&req, &project(&req, found.at("id"))?))
    });
    api.add("projects.folder", |req| async move {
        let id = project(&req, req.arg(0))?.at("id").clone();
        let action = req.arg(1);
        let path = if action == &json!("add") { req.handler("listFolders", vec![req.arg(2).clone()]).await?.at("path").clone() } else { req.arg(2).clone() };
        req.handler("editProjectFolder", vec![id.clone(), action.clone(), path]).await?;
        Ok(project_view(&req, &project(&req, &id)?))
    });
    api.add("projects.clone", |req| async move {
        let parent = if truth(req.arg(1)) { req.handler("listFolders", vec![req.arg(1).clone()]).await?.at("path").clone() } else { req.arg(1).clone() };
        let into = if truth(req.arg(2)) { project(&req, req.arg(2))?.at("id").clone() } else { req.arg(2).clone() };
        let id = req.handler("cloneProjectRepository", vec![req.arg(0).clone(), parent, into]).await?;
        Ok(project_view(&req, &project(&req, &id)?))
    });
    api.add("projects.edit", |req| async move {
        let found = project(&req, req.arg(0))?;
        let patch = req.options(1);
        if !patch.is_object() {
            return Err(bad("Give what to change."));
        }
        let mut update = Map::new();
        for key in ["name", "description", "color", "mode", "shipBypassRules"] {
            if let Some(value) = patch.get(key) {
                update.insert(key.into(), value.clone());
            }
        }
        // The folder is chosen by the app's own rule, as a phone chooses one; what comes back is the real path.
        if let Some(folder) = patch.get("folder") {
            let chosen = if folder.is_null() {
                Value::Null
            } else {
                req.handler("listFolders", vec![json!(text(folder, 4000, "a folder's full path")?)]).await?.at("path").clone()
            };
            update.insert("folder".into(), chosen);
        }
        if update.is_empty() {
            return Err(bad("Give what to change."));
        }
        req.handler("updateProject", vec![found.at("id").clone(), Value::Object(update)]).await?;
        Ok(project_view(&req, &project(&req, found.at("id"))?))
    });
    // Takes the project out of Botkins. Its folder's files are not touched. The answer says what went with it.
    api.add("projects.remove", |req| async move {
        let found = project(&req, req.arg(0))?;
        let shown = project_view(&req, &found);
        req.handler("removeProject", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "name": found.at("name"), "folder": shown.at("folder"), "todos": todos_of(&found).len(), "chats": shown.at("chats")}))
    });
    // The artifacts attached to a project, newest first.
    api.add("projects.artifacts", |req| async move {
        let found = project(&req, req.arg(0))?;
        let items = req.handler("projectArtifacts", vec![found.at("id").clone()]).await?;
        Ok(json!({"project": named(&found), "items": items.at("items")}))
    });
    api.add("projects.addArtifact", |req| async move {
        let found = project(&req, req.arg(0))?;
        req.handler("addProjectArtifact", vec![found.at("id").clone(), json!(text(req.arg(1), 4096, "an artifact's id or path")?)]).await?;
        let items = req.handler("projectArtifacts", vec![found.at("id").clone()]).await?;
        Ok(json!({"project": named(&found), "items": items.at("items")}))
    });
    api.add("projects.removeArtifact", |req| async move {
        let found = project(&req, req.arg(0))?;
        req.handler("removeProjectArtifact", vec![found.at("id").clone(), json!(text(req.arg(1), 4096, "an artifact's id")?)]).await?;
        let items = req.handler("projectArtifacts", vec![found.at("id").clone()]).await?;
        Ok(json!({"project": named(&found), "items": items.at("items")}))
    });
    // Show or set whether autonomous Ship may bypass branch rulesets after required checks pass (off by default).
    api.add("projects.shipBypass", |req| async move {
        let found = project(&req, req.arg(0))?;
        if req.has(1) {
            let value = req.arg(1);
            let flag = match value {
                Value::Bool(flag) => Some(*flag),
                Value::String(word) if word == "on" || word == "true" => Some(true),
                Value::String(word) if word == "off" || word == "false" => Some(false),
                _ => None,
            };
            let Some(flag) = flag else { return Err(bad("Use on or off.")) };
            req.handler("setProjectShipBypassRules", vec![found.at("id").clone(), json!(flag)]).await?;
        }
        let again = project(&req, found.at("id"))?;
        Ok(json!({"project": named(&found), "shipBypassRules": truth(again.at("shipBypassRules"))}))
    });
}

fn change_calls(api: &mut Api) {
    // What changed in the project's folder (git), and which files a commit would take: each file has `commit: true` or `false`.
    api.add("projects.changes", |req| async move { changes_of(&req, &project(&req, req.arg(0))?, Some(req.arg(1))).await });
    api.add("projects.diff", |req| async move {
        let found = project(&req, req.arg(0))?;
        need_folder(&found)?;
        let file = text(req.arg(1), 4096, "a file's path in the repository")?;
        let shown = req.handler("projectDiff", vec![found.at("id").clone(), req.arg(1).clone(), req.arg(2).clone()]).await?;
        let mut map = Map::new();
        map.insert("project".into(), named(&found));
        map.insert("file".into(), json!(file));
        if let Some(more) = shown.as_object() {
            map.extend(more.clone());
        }
        Ok(Value::Object(map))
    });
    // Commits the changes of the project's folder with the message. `expected` is the list of paths that the caller was shown.
    api.add("projects.commit", |req| async move {
        let found = project(&req, req.arg(0))?;
        let words = text(req.arg(1), 2000, "a commit message (up to 2000 characters)")?;
        let shown = changes_of(&req, &found, Some(req.arg(3))).await?;
        let name = js::string(found.at("name"));
        if !truth(shown.at("repo")) {
            return Err(coded("NO_REPOSITORY", format!("The folder of {name} is not a git repository, so there is nothing to commit.")));
        }
        let files: Vec<&Value> = shown.list("files").iter().filter(|file| truth(file.at("commit"))).collect();
        if files.is_empty() {
            return Err(coded("NOTHING_TO_COMMIT", format!("There is nothing to commit in {name}.")));
        }
        if req.has(2) {
            let expected = req.arg(2);
            let Some(paths) = expected.as_array().filter(|paths| paths.iter().all(Value::is_string)) else {
                return Err(bad("The files that were shown are a list of paths."));
            };
            let now: Vec<&Value> = files.iter().map(|file| file.at("path")).collect();
            if now.len() != paths.len() || now.iter().any(|path| !paths.contains(path)) {
                return Err(coded("CHANGED", "The changes are not the files that were shown. Look at them again with `botkins projects changes`."));
            }
        }
        let commit = req.handler("projectCommit", vec![found.at("id").clone(), json!(words), shown.at("folder").clone()]).await?;
        Ok(json!({"project": named(&found), "name": found.at("name"), "commit": commit, "files": files.len()}))
    });
}

fn chat_calls(api: &mut Api) {
    // Opens a chat in the project for one bot, or for 2 to 6 (a group). It sends no message: no turn of a model starts.
    api.add("projects.chat", |req| async move {
        let found = project(&req, req.arg(0))?;
        let options = req.options(1).clone();
        let bots = bots_named(&req, &options)?;
        let wanted = if truth(options.at("mode")) { options.at("mode").clone() } else if truth(found.at("mode")) { found.at("mode").clone() } else { json!("default") };
        let mode = one_of(&MODES, &wanted, "A mode")?;
        if mode == "yolo" && options.at("agreed") != &json!(true) {
            return Err(coded(
                "NEEDS_YES",
                "A chat in the mode yolo needs a yes: each request of the bot in it gets a yes with no question. Show that to the person, and give `agreed: true` (on the command line, `--yes`).",
            ));
        }
        let ids: Vec<Value> = bots.iter().map(|entry| entry.at("id").clone()).collect();
        let chat_id = req.handler("startProjectChat", vec![Value::Array(ids), found.at("id").clone(), json!(mode), options.at("folder").clone()]).await?;
        let made = crate::lookup::chat_head(&req.ws, chat_id.as_str().unwrap_or(""))?;
        let mut out = Map::new();
        out.insert("chatId".into(), chat_id);
        out.insert("project".into(), named(&found));
        out.insert("bots".into(), Value::Array(bots.iter().map(|entry| json!({"id": entry.at("id"), "name": entry.at("name")})).collect()));
        out.insert("mode".into(), made.at("mode").clone());
        if truth(found.at("folder")) {
            out.insert("folder".into(), if truth(made.at("folder")) { made.at("folder").clone() } else { found.at("folder").clone() });
        }
        Ok(Value::Object(out))
    });
    // The project's own chat, made the first time. With `message`, sends it to one agent.
    api.add("projects.talk", |req| async move {
        let found = project(&req, req.arg(0))?;
        let options = req.options(1).clone();
        let chosen = if truth(options.at("bot")) { Some(bot(&req.ws, options.at("bot"))?) } else { None };
        let sending = options.has("message");
        let from = if sending { sent_from(&req, &options)? } else { None };
        let chat_id = req.handler("projectChat", vec![found.at("id").clone(), chosen.as_ref().map_or(Value::Null, |chosen| chosen.at("id").clone())]).await?;
        let id = chat_id.as_str().unwrap_or("").to_owned();
        let chat = crate::lookup::chat_head(&req.ws, &id)?;
        let before = req.ws.read().chat(&id).map_or(0, |chat| chat.messages.len());
        if sending {
            let words = text(options.at("message"), 32000, "the message")?;
            if crate::chat::script_in(&req, &id, &json!(words)).is_some() {
                return Err(bad("A project chat takes plain messages, not script commands."));
            }
            let agent_id = chosen
                .as_ref()
                .map(|chosen| chosen.at("id").clone())
                .unwrap_or_else(|| if truth(chat.at("lastAgent")) { chat.at("lastAgent").clone() } else { chat.at("botId").clone() });
            let mut agent = Map::new();
            agent.insert("botId".into(), agent_id);
            if options.has("model") {
                agent.insert("model".into(), json!({"model": text(options.at("model"), 200, "the model")?}));
            }
            let mut sending_options = Map::new();
            sending_options.insert("delivery".into(), json!("queue"));
            sending_options.insert("agent".into(), Value::Object(agent));
            if let Some(from) = from {
                sending_options.insert("from".into(), from);
            }
            req.handler("send", vec![json!(id), json!(words), Value::Object(sending_options)]).await?;
        }
        let chat = crate::lookup::chat_head(&req.ws, &id)?;
        let agent_id = if truth(chat.at("lastAgent")) { chat.at("lastAgent").clone() } else { chat.at("botId").clone() };
        let agent = crate::lookup::bots(&req.ws).into_iter().find(|entry| entry.at("id") == &agent_id);
        let mut out = Map::new();
        out.insert("chatId".into(), chat_id);
        out.insert("project".into(), named(&found));
        out.insert("after".into(), json!(before));
        if let Some(agent) = agent {
            out.insert("agent".into(), json!({"id": agent.at("id"), "name": agent.at("name")}));
        }
        Ok(Value::Object(out))
    });
    // A project's coordinator: `{ bot?, model?, thinking? }`. With `options` it sets it; `{ clear: true }` takes it away.
    api.add("projects.coordinator", |req| async move {
        let found = project(&req, req.arg(0))?;
        let options = req.arg(1).clone();
        let id = found.at("id").clone();
        if truth(options.at("clear")) {
            req.handler("setProjectCoordinator", vec![id.clone(), Value::Null]).await?;
        } else if options.has("bot") {
            let chosen = bot(&req.ws, options.at("bot"))?;
            let mut next = Map::new();
            next.insert("botId".into(), chosen.at("id").clone());
            if options.has("model") {
                next.insert("model".into(), json!({"model": text(options.at("model"), 200, "the model")?}));
            }
            if options.has("thinking") {
                let level = one_of(&["low", "medium", "high", "xhigh"], options.at("thinking"), "A thinking level")?;
                next.insert("thinking".into(), json!(level));
            }
            let routing = project(&req, &id)?.at("coordinator").at("routing").clone();
            if truth(&routing) {
                next.insert("routing".into(), routing);
            }
            req.handler("setProjectCoordinator", vec![id.clone(), Value::Object(next)]).await?;
        }
        // Decision-model routing: --decision provider/model|inherit|off, --sensitivity, --gate-wakes on|off.
        if options.has("decision") || options.has("sensitivity") || options.has("gateWakes") {
            let current = project(&req, &id)?.at("coordinator").clone();
            if !truth(&current) {
                return Err(bad("Set this project's coordinator first, with --bot."));
            }
            let mut routing = current.at("routing").as_object().cloned().unwrap_or_default();
            if options.has("decision") {
                let words = js::string(options.at("decision"));
                if words == "inherit" {
                    routing.shift_remove("model");
                } else if words == "off" {
                    routing.insert("model".into(), json!("off"));
                } else {
                    let at = words.find('/').filter(|at| *at >= 1).ok_or_else(|| bad("Name the decision model as provider/model, or inherit or off."))?;
                    routing.insert("model".into(), json!({"provider": &words[..at], "model": &words[at + 1..]}));
                }
            }
            if options.has("sensitivity") {
                routing.insert("sensitivity".into(), json!(one_of(&["conservative", "balanced"], options.at("sensitivity"), "A sensitivity")?));
            }
            if options.has("gateWakes") {
                if one_of(&["on", "off"], options.at("gateWakes"), "Wake gating")? == "on" {
                    routing.insert("gateWakes".into(), json!(true));
                } else {
                    routing.shift_remove("gateWakes");
                }
            }
            let mut rest = current.as_object().cloned().unwrap_or_default();
            rest.shift_remove("routing");
            if !routing.is_empty() {
                rest.insert("routing".into(), Value::Object(routing));
            }
            req.handler("setProjectCoordinator", vec![id.clone(), Value::Object(rest)]).await?;
        }
        let c = project(&req, &id)?.at("coordinator").clone();
        let shown = if truth(&c) {
            let who = crate::lookup::bots(&req.ws).into_iter().find(|entry| entry.at("id") == c.at("botId"));
            let mut map = Map::new();
            map.insert("bot".into(), who.map_or_else(|| json!({"id": c.at("botId"), "name": null}), |who| json!({"id": who.at("id"), "name": who.at("name")})));
            if truth(c.at("model")) {
                map.insert("model".into(), c.at("model").at("model").clone());
            }
            for key in ["thinking", "routing"] {
                if truth(c.at(key)) {
                    map.insert(key.into(), c.at(key).clone());
                }
            }
            Value::Object(map)
        } else {
            Value::Null
        };
        Ok(json!({"project": named(&found), "coordinator": shown}))
    });
    // Test routing: what the project's decision model would do with a sample message. Sends nothing.
    api.add("projects.route", |req| async move {
        let found = project(&req, req.arg(0))?;
        let mut given = vec![found.at("id").clone()];
        let choice = if truth(req.arg(2)) {
            let words = js::string(req.arg(2));
            let at = words.find('/').filter(|at| *at >= 1).ok_or_else(|| bad("Name the decision model as provider/model."))?;
            Some(json!({"provider": &words[..at], "model": &words[at + 1..]}))
        } else {
            None
        };
        given.push(json!(text(req.arg(1), 4000, "the sample message")?));
        given.extend(choice);
        req.handler("testProjectRouting", given).await
    });
    // A project's Brief. With `options.text` it replaces it ("" clears it).
    api.add("projects.brief", |req| async move {
        let found = project(&req, req.arg(0))?;
        let options = req.arg(1);
        let brief = if options.has("text") {
            let Some(words) = options.at("text").as_str().filter(|words| js::len(words) <= 20000) else {
                return Err(bad("Give the brief as text of up to 20,000 characters."));
            };
            req.handler("setProjectBrief", vec![found.at("id").clone(), json!(words)]).await?
        } else {
            req.handler("projectBrief", vec![found.at("id").clone()]).await?
        };
        let mut map = Map::new();
        map.insert("project".into(), named(&found));
        if let Some(more) = brief.as_object() {
            map.extend(more.clone());
        }
        Ok(Value::Object(map))
    });
    // Where every thread and task of a project stands.
    api.add("projects.threadStatus", |req| async move {
        let found = project(&req, req.arg(0))?;
        req.handler("projectThreadStatus", vec![found.at("id").clone()]).await
    });
    // Opens a thread in a project: `{ bot, prompt, where?: "worktree" | "checkout" | "chat", title? }`.
    api.add("projects.threadStart", |req| async move {
        let found = project(&req, req.arg(0))?;
        let options = req.options(1).clone();
        let chosen = bot(&req.ws, options.at("bot"))?;
        let place = if options.has("where") { Some(one_of(&["worktree", "checkout", "chat"], options.at("where"), "Where")?) } else { None };
        let mut start = Map::new();
        start.insert("botId".into(), chosen.at("id").clone());
        start.insert("prompt".into(), json!(text(options.at("prompt"), 32000, "the prompt")?));
        if let Some(place) = place {
            start.insert("where".into(), json!(place));
        }
        if options.has("title") {
            start.insert("title".into(), json!(text(options.at("title"), 200, "the title")?));
        }
        no_identity(&req, &options)?;
        let started = req.handler("startProjectThread", vec![found.at("id").clone(), Value::Object(start)]).await?;
        let mut map = Map::new();
        map.insert("project".into(), named(&found));
        map.insert("bot".into(), json!({"id": chosen.at("id"), "name": chosen.at("name")}));
        if let Some(more) = started.as_object() {
            map.extend(more.clone());
        }
        Ok(Value::Object(map))
    });
}

fn job_calls(api: &mut Api) {
    // A project's jobs, newest first.
    api.now("jobs.list", |req| {
        let found = project(req, req.arg(0))?;
        let mut jobs: Vec<Value> = job_chats(req).into_iter().filter(|chat| chat.at("projectId") == found.at("id")).collect();
        jobs.sort_by(|a, b| {
            let (a, b) = (a.at("job").number("createdAt").unwrap_or(0.0), b.at("job").number("createdAt").unwrap_or(0.0));
            b.partial_cmp(&a).unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(json!({"project": named(&found), "jobs": jobs.iter().map(|chat| job_view(req, chat)).collect::<Vec<_>>()}))
    });
    // Where the project's jobs start, and the setup commands from .botkins/worktrees.json.
    api.add("jobs.setup", |req| async move {
        let found = project(&req, req.arg(0))?;
        let shown = req.handler("projectJobSetup", vec![found.at("id").clone(), req.arg(1).clone()]).await?;
        let mut map = Map::new();
        map.insert("project".into(), named(&found));
        if let Some(more) = shown.as_object() {
            map.extend(more.clone());
        }
        Ok(Value::Object(map))
    });
    // Says yes to the setup commands the caller showed the person. They run outside any sandbox, so this needs the mark `{ agreed: true }`.
    api.add("jobs.allowSetup", |req| async move {
        if !person_agreed(req.arg(3)) {
            return Err(coded(
                "NEEDS_YES",
                "Allowing a repository's setup commands needs a yes of the person: they run on this computer, outside any sandbox. Show them to the person and give `{ \"agreed\": true }` as the last argument (`botkins jobs allow-setup` asks at a terminal; no flag gives it), or allow them in the app.",
            ));
        }
        let found = project(&req, req.arg(0))?;
        let hash = text(req.arg(1), 64, "the setup's hash")?;
        req.handler("approveJobSetup", vec![found.at("id").clone(), req.arg(2).clone(), json!(hash)]).await?;
        Ok(json!({"project": named(&found)}))
    });
    // Starts a job for each bot.
    api.add("jobs.start", |req| async move {
        let found = project(&req, req.arg(0))?;
        let options = req.options(1).clone();
        let bots = bots_named(&req, &options)?;
        let wanted = if truth(options.at("mode")) { options.at("mode").clone() } else if truth(found.at("mode")) { found.at("mode").clone() } else { json!("default") };
        let mode = one_of(&MODES, &wanted, "A mode")?;
        if mode == "yolo" && options.at("agreed") != &json!(true) {
            return Err(coded(
                "NEEDS_YES",
                "A job in the mode yolo needs a yes: each request of the bot in it gets a yes with no question. Show that to the person, and give `agreed: true` (on the command line, `--yes`).",
            ));
        }
        let mut start = Map::new();
        start.insert("botIds".into(), Value::Array(bots.iter().map(|entry| entry.at("id").clone()).collect()));
        start.insert("prompt".into(), json!(text(options.at("prompt"), 32000, "the prompt")?));
        start.insert("where".into(), json!(if truth(options.at("checkout")) { "checkout" } else { "worktree" }));
        start.insert("mode".into(), json!(mode));
        if truth(options.at("folder")) {
            start.insert("folder".into(), options.at("folder").clone());
        }
        if truth(options.at("carry")) {
            start.insert("carry".into(), json!(true));
        }
        no_identity(&req, &options)?;
        let ids = req.handler("startProjectJob", vec![found.at("id").clone(), Value::Object(start)]).await?;
        let mut jobs = Vec::new();
        for id in ids.as_array().into_iter().flatten() {
            jobs.push(job_view(&req, &crate::lookup::chat_head(&req.ws, id.as_str().unwrap_or(""))?));
        }
        Ok(json!({"project": named(&found), "jobs": jobs}))
    });
    api.add("jobs.status", |req| async move {
        let chat = job_chat(&req, req.arg(0))?;
        let shown = req.handler("projectJobStatus", vec![chat.at("id").clone()]).await?;
        let mut map = Map::new();
        map.insert("job".into(), job_view(&req, &chat));
        if let Some(more) = shown.as_object() {
            map.extend(more.clone());
        }
        Ok(Value::Object(map))
    });
    // Merges into the person's checkout, so it needs the mark `{ agreed: true }` of a person's yes.
    api.add("jobs.bringIn", |req| async move {
        if !person_agreed(req.arg(2)) {
            return Err(coded(
                "NEEDS_YES",
                "Bringing a job in changes your checkout, so it needs a yes of the person. Show the files to the person and give `{ \"agreed\": true }` as the last argument (`botkins jobs bring-in` asks at a terminal; no flag gives it), or bring it in from the app.",
            ));
        }
        let chat = job_chat(&req, req.arg(0))?;
        let shown = req.handler("bringInJob", vec![chat.at("id").clone(), req.arg(1).clone()]).await?;
        let mut map = Map::new();
        map.insert("job".into(), job_view(&req, &chat));
        if let Some(more) = shown.as_object() {
            map.extend(more.clone());
        }
        Ok(Value::Object(map))
    });
    for (name, handler) in [("jobs.catchUp", "catchUpJob"), ("jobs.remove", "removeJobWorktree"), ("jobs.startAnyway", "startJobTurn")] {
        api.add(name, move |req| async move {
            let chat = job_chat(&req, req.arg(0))?;
            req.handler(handler, vec![chat.at("id").clone()]).await?;
            Ok(json!({"job": job_view(&req, &chat)}))
        });
    }
}

fn todo_calls(api: &mut Api) {
    api.now("todos.list", |req| Ok(todos_view(&project(req, req.arg(0))?)));
    // One to-do, by its id, its words or its number.
    api.now("todos.get", |req| {
        let found = project(req, req.arg(0))?;
        Ok(json!({"project": named(&found), "todo": todo(&found, req.arg(1))?}))
    });
    api.add("todos.add", |req| async move {
        let found = project(&req, req.arg(0))?;
        let id = req.handler("addTodo", vec![found.at("id").clone(), req.arg(1).clone()]).await?;
        let again = project(&req, found.at("id"))?;
        let all = todos_of(&again);
        let at = all.iter().position(|entry| entry.at("id") == &id);
        Ok(json!({"project": named(&found), "todo": at.map_or(Value::Null, |at| todo_view(&all[at], at))}))
    });
    // Changes `{ text?, done? }` of one to-do.
    api.add("todos.edit", |req| async move {
        let found = project(&req, req.arg(0))?;
        let target = todo(&found, req.arg(1))?;
        let patch = req.options(2);
        if !patch.is_object() {
            return Err(bad("Give what to change."));
        }
        let mut update = Map::new();
        for key in ["text", "done"] {
            if let Some(value) = patch.get(key) {
                update.insert(key.into(), value.clone());
            }
        }
        if update.is_empty() {
            return Err(bad("Give what to change."));
        }
        req.handler("updateTodo", vec![found.at("id").clone(), target.at("id").clone(), Value::Object(update)]).await?;
        let again = project(&req, found.at("id"))?;
        Ok(json!({"project": named(&found), "todo": todo(&again, target.at("id"))?}))
    });
    // Moves a to-do one place up (-1) or down (1).
    api.add("todos.move", |req| async move {
        let found = project(&req, req.arg(0))?;
        let target = todo(&found, req.arg(1))?;
        req.handler("moveTodo", vec![found.at("id").clone(), target.at("id").clone(), req.arg(2).clone()]).await?;
        let mut shown = todos_view(&project(&req, found.at("id"))?);
        shown.put("moved", target.at("id").clone());
        Ok(shown)
    });
    api.add("todos.remove", |req| async move {
        let found = project(&req, req.arg(0))?;
        let target = todo(&found, req.arg(1))?;
        req.handler("deleteTodo", vec![found.at("id").clone(), target.at("id").clone()]).await?;
        Ok(json!({"project": named(&found), "removed": target.at("id"), "text": target.at("text")}))
    });
}

/// The task someone means by its title or id.
fn task_named(req: &Req, reference: &Value) -> Result<Value> {
    let tasks: Vec<Value> = req.ws.read().docs(Docs::Tasks).to_vec();
    Ok(pick(&tasks, reference, "task", "botkins tasks list", &|entry| js::string(entry.at("title")), false, 200)?.clone())
}

/// The note with the id that a person typed.
fn note(req: &Req) -> Result<Value> {
    let id = text(req.arg(0), 80, "a note's id")?;
    Notes::new().find(&req.ws, &id)?.ok_or_else(|| coded("NOT_FOUND", format!("There is no note with the id {id}. See `botkins notes list`.")))
}

fn note_calls(api: &mut Api) {
    // The working notes, oldest first: `{ task?, project?, bot?, kind?, resolved? }`. Only current notes unless `resolved`.
    api.now("notes.list", |req| {
        let options = req.options(0);
        if !options.is_object() {
            return Err(bad("Give a task, a project or a bot, or nothing for every note."));
        }
        let task = if options.has("task") { Some(task_named(req, options.at("task"))?.at("id").clone()) } else { None };
        let project = if options.has("project") { Some(project(req, options.at("project"))?.at("id").clone()) } else { None };
        let author = if options.has("bot") { Some(bot(&req.ws, options.at("bot"))?.at("id").clone()) } else { None };
        let kind = if options.has("kind") { Some(one_of(&NOTE_KINDS, options.at("kind"), "A kind")?) } else { None };
        let facts = Facts::new(&req.ws.read(), None);
        let resolved = options.at("resolved") == &json!(true);
        Ok(Notes::new()
            .all(&req.ws, &facts)?
            .iter()
            .filter(|note| {
                (resolved || facts.current(note))
                    && task.as_ref().is_none_or(|task| note.at("taskId") == task)
                    && project.as_ref().is_none_or(|project| note.at("projectId") == project)
                    && author.as_ref().is_none_or(|author| note.at("botId") == author)
                    && kind.as_ref().is_none_or(|kind| note.at("kind") == &json!(kind))
            })
            .map(|note| notes::view(&facts, note))
            .collect())
    });
    api.now("notes.get", |req| {
        let found = note(req)?;
        Ok(notes::view(&Facts::new(&req.ws.read(), None), &found))
    });
    // Marks a project's note as no longer current, as the person.
    api.add("notes.resolve", |req| async move {
        let found = note(&req)?;
        if !truth(found.at("projectId")) {
            return Err(bad("This note is on a task with no project. Delete it with `botkins notes remove` instead."));
        }
        let mut args = vec![found.at("projectId").clone(), found.at("id").clone()];
        if req.options(1).has("reason") {
            args.push(json!(text(req.options(1).at("reason"), 200, "the reason, in up to 200 characters")?));
        }
        req.handler("resolveProjectNote", args).await
    });
    // The person's own delete: the note is gone.
    api.add("notes.remove", |req| async move {
        let found = note(&req)?;
        req.handler("deleteNote", vec![found.at("id").clone()]).await?;
        let mut gone = Map::new();
        gone.insert("removed".into(), found.at("id").clone());
        for key in ["kind", "by"] {
            if found.has(key) {
                gone.insert(key.into(), found.at(key).clone());
            }
        }
        Ok(Value::Object(gone))
    });
    // One view of a project's notebook: `{ project, notes, next?, pages? }`.
    api.add("notes.notebook", |req| async move {
        let found = project(&req, req.arg(0))?;
        let options = req.options(1);
        if !options.is_object() {
            return Err(bad("Give what the notebook shows, or nothing for its overview."));
        }
        let mut query = Map::new();
        if options.has("view") {
            query.insert("view".into(), json!(one_of(&["overview", "journal", "wiki"], options.at("view"), "A view")?));
        }
        if options.has("kind") {
            query.insert("kind".into(), json!(one_of(&NOTE_KINDS, options.at("kind"), "A kind")?));
        }
        if options.has("task") {
            let tasks: Vec<Value> = req.ws.read().docs(Docs::Tasks).to_vec();
            let found = pick(&tasks, options.at("task"), "task", "botkins tasks list", &|entry| js::string(entry.at("title")), false, 200)?;
            query.insert("task".into(), found.at("id").clone());
        }
        if options.has("limit") {
            query.insert("limit".into(), options.at("limit").clone());
        }
        for key in ["history", "query", "author", "topic", "since", "until", "cursor"] {
            if options.has(key) {
                query.insert(key.into(), json!(text(options.at(key), 200, &format!("the notebook's {key}"))?));
            }
        }
        let shown = req.handler("projectNotebook", vec![found.at("id").clone(), Value::Object(query)]).await?;
        let mut map = Map::new();
        map.insert("project".into(), named(&found));
        if let Some(more) = shown.as_object() {
            map.extend(more.clone());
        }
        Ok(Value::Object(map))
    });
    // Writes a note in a project as the person. Who wrote it is the app's to say.
    api.add("notes.add", |req| async move {
        let found = project(&req, req.arg(0))?;
        let input = req.arg(1);
        if !input.is_object() {
            return Err(bad("Give the note: its kind and its text."));
        }
        let mut note = Map::new();
        note.insert("kind".into(), json!(one_of(&NOTE_KINDS, input.at("kind"), "A kind")?));
        note.insert("text".into(), json!(text(input.at("text"), 4000, "the note")?));
        for key in ["topic", "branch", "pr", "commit", "artifact", "replaces"] {
            if let Some(value) = input.get(key) {
                note.insert(key.into(), value.clone());
            }
        }
        if input.at("suggestWiki") == &json!(true) {
            note.insert("suggestWiki".into(), json!(true));
        }
        let saved = req.handler("saveProjectNote", vec![found.at("id").clone(), Value::Object(note)]).await?;
        let mut map = saved.as_object().cloned().unwrap_or_default();
        map.insert("project".into(), found.at("name").clone());
        Ok(Value::Object(map))
    });
}

/// Artifacts and a chat's files: the app's own reads, with what a caller gave checked first.
pub fn add_files(api: &mut Api) {
    // One page of a bot's artifacts. `options`: `{ bot, chat?, kind?: "files" | "media", folder?, cursor? }`.
    api.add("artifacts.list", |req| async move {
        let options = req.options(0);
        if !options.is_object() {
            return Err(bad("Give the bot."));
        }
        let wanted = bot(&req.ws, options.at("bot"))?;
        let mut given = Map::new();
        given.insert("botId".into(), wanted.at("id").clone());
        for (key, name) in [("chat", "chatId"), ("kind", "kind"), ("folder", "folder"), ("cursor", "cursor")] {
            if let Some(value) = options.get(key) {
                given.insert(name.into(), value.clone());
            }
        }
        req.handler("artifacts.list", vec![Value::Object(given)]).await
    });
    // One piece of an artifact: `{ artifact, encoding: "base64", data, offset, nextOffset }`. Up to 512 KB each time.
    api.add("artifacts.read", |req| async move {
        let id = text(req.arg(0), 4096, "an artifact's id or path")?;
        let range = req.arg(1);
        let mut given = vec![json!(id)];
        if truth(range) && range.is_object() {
            let mut asked = Map::new();
            for key in ["offset", "length"] {
                if let Some(value) = range.get(key) {
                    asked.insert(key.into(), value.clone());
                }
            }
            given.push(Value::Object(asked));
        }
        req.handler("artifacts.read", given).await
    });
    // The artifacts of a chat's bots that these paths name, in the order given (null for a path that is none).
    api.add("artifacts.resolve", |req| async move {
        let chat = text(req.arg(0), 200, "a chat's id")?;
        let mut given = Map::new();
        given.insert("chatId".into(), json!(chat));
        if let Some(paths) = Some(req.arg(1)).filter(|paths| !paths.is_null()) {
            given.insert("paths".into(), paths.clone());
        }
        req.handler("artifacts.resolve", vec![Value::Object(given)]).await
    });
    // Where a chat's file browser starts, and its quick places: `{ start, places }`.
    api.add("files.places", |req| async move { req.handler("files.places", vec![json!(text(req.arg(0), 200, "a chat's id")?)]).await });
    // One folder, by its whole path; the chat's start without one.
    api.add("files.list", |req| async move {
        let options = req.options(0);
        if !options.is_object() {
            return Err(bad("Give the chat, and a folder if you like."));
        }
        let mut given = Map::new();
        given.insert("chatId".into(), json!(text(options.at("chat"), 200, "a chat's id")?));
        if options.has("path") && options.at("path") != &json!("") {
            given.insert("path".into(), json!(text(options.at("path"), 4096, "a folder's full path")?));
        }
        req.handler("files.list", vec![Value::Object(given)]).await
    });
    // Files and folders found by name under a folder (the chat's start without one).
    api.add("files.find", |req| async move {
        let options = req.options(0);
        if !options.is_object() {
            return Err(bad("Give the chat and what to find."));
        }
        let mut given = Map::new();
        given.insert("chatId".into(), json!(text(options.at("chat"), 200, "a chat's id")?));
        if options.has("path") && options.at("path") != &json!("") {
            given.insert("path".into(), json!(text(options.at("path"), 4096, "a folder's full path")?));
        }
        given.insert("query".into(), json!(text(options.at("query"), 200, "what to find")?));
        if options.has("limit") {
            given.insert("limit".into(), options.at("limit").clone());
        }
        req.handler("files.find", vec![Value::Object(given)]).await
    });
}

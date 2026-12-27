//! Puts projects, jobs, the coordinator and working notes in the host: the calls of `runtime.mjs`
//! that belong to them, what the apps are shown, the tools of the bots, and the traits of
//! `bk-core` that others ask projects through.

use std::{collections::HashMap, path::PathBuf, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, now_ms};
use bk_core::{BoxFuture, Call, Event, Feature, Projects, Prompting, Registry, Sending, Turn, Workspace, rules};
use bk_state::{Chat, Docs, Run, State};
use parking_lot::Mutex;
use tokio::sync::OnceCell;

use crate::{
    browse::{Folders, device_args},
    channel_repo::ChannelRepos,
    channel_work::{self, ChannelTools, ChannelWork},
    clone::clone_project_repository,
    coordinator::PROJECT_COORDINATOR,
    identity::project_prompt_options,
    inbox::InboxTools,
    jobs::{Jobs, PROJECT_JOBS},
    lead::{Coordinator, Started, Thread},
    notes::{Facts, NoteTools, Notes},
    others::Others,
    projects,
    prs::PullRequests,
    tools::ProjectTools,
};

type Shared = Arc<OnceCell<Result<Value>>>;

/// What the host keeps for projects: their jobs, their coordinator, their notes, the folder
/// browser and the pull request panel. Give it to whatever needs more than a call.
pub struct ProjectsFeature {
    pub others: Others,
    pub jobs: Arc<Jobs>,
    pub coordinator: Arc<Coordinator>,
    pub notes: Arc<Notes>,
    pub folders: Arc<Folders>,
    pub pull_requests: Arc<PullRequests>,
    /// Channels' goals, Lead, Brief and history, and the repositories they follow.
    pub channels: Arc<ChannelWork>,
    /// Reads of one folder's changes that are under way: calls made meanwhile share the answer.
    changing: Mutex<HashMap<PathBuf, Shared>>,
}

/// Puts the feature in the host with nothing of the others (no task board, no decision models).
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<ProjectsFeature> {
    install_with(ws, registry, Others::default(), Folders::new(home_folder(), bk_credentials::tools::this_platform(), None), PullRequests::new(None, None))
}

fn home_folder() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

/// Puts the feature in the host, with what the others give.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, others: Others, folders: Folders, pull_requests: PullRequests) -> Arc<ProjectsFeature> {
    let jobs = Jobs::new(ws, others.clone());
    let coordinator = Coordinator::new(ws, others.clone(), jobs.clone());
    let repos = ChannelRepos::new(others.clone(), jobs.clone());
    jobs.follows(&repos);
    let channels = ChannelWork::new(others.clone(), repos);
    let me = Arc::new(ProjectsFeature {
        others,
        jobs,
        coordinator,
        notes: Arc::new(Notes::new()),
        folders: Arc::new(folders),
        pull_requests: Arc::new(pull_requests),
        channels,
        changing: Mutex::new(HashMap::new()),
    });
    me.coordinator.listen(ws);
    me.listen(ws);
    ws.add_feature(me.clone());
    ws.put_projects(me.clone());
    me.register(registry);
    me
}

fn texts(call: &Call, index: usize) -> &str {
    call.args.text(index).unwrap_or_default()
}

fn nothing() -> Result<Value> {
    Ok(Value::Null)
}

/// What the Link lists of what the person's computer may show: `[]` when there is none.
fn trace_of(routing: &Value) -> Option<Value> {
    if !routing.truthy_value() {
        return None;
    }
    let mut out = Map::new();
    for key in ["botId", "model"] {
        if let Some(held) = routing.as_object().and_then(|map| map.get(key)) {
            out.insert(key.to_owned(), held.clone());
        }
    }
    if let Some(confidence) = routing.at("confidence").as_f64().filter(|number| number.is_finite()) {
        out.insert("confidence".into(), json!(confidence));
    }
    out.insert("specialist".into(), json!(routing.at("specialist") == &Value::Bool(true)));
    if let Some(reason) = routing.as_object().and_then(|map| map.get("reason")) {
        out.insert("reason".into(), reason.clone());
    }
    if let Some(latency) = routing.at("latencyMs").as_f64().filter(|number| number.is_finite()) {
        out.insert("latencyMs".into(), json!(latency));
    }
    Some(Value::Object(out))
}

trait Present {
    fn truthy_value(&self) -> bool;
}

impl Present for Value {
    fn truthy_value(&self) -> bool {
        bk_base::json::truthy(self)
    }
}

impl ProjectsFeature {
    /// A turn that ends in a followed branch, and a push to a followed repository, make a sync due.
    fn listen(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let repos = Arc::downgrade(&self.channels.repos);
        ws.events.on(move |ws, event| {
            let Some(repos) = repos.upgrade() else { return };
            if tokio::runtime::Handle::try_current().is_err() {
                return;
            }
            match event {
                Event::Turn { chat, .. } => repos.turn_ended(ws, chat),
                Event::Told { name: "github.push", about } => {
                    repos.pushed(ws, about.text("repository").unwrap_or_default(), about.text("ref"));
                }
                _ => {}
            }
        });
    }

    fn busy(&self) -> impl Fn(&str) -> bool + '_ {
        |chat| self.jobs.is_busy(chat)
    }

    /// The project a call names, as it is now.
    fn project(state: &State, id: &str) -> Result<Value> {
        projects::get(state, id).cloned()
    }

    /// Reads a folder's changes once for every call that comes while it is read.
    async fn changes(&self, path: PathBuf) -> Result<Value> {
        let cell = self.changing.lock().entry(path.clone()).or_default().clone();
        let answer = cell
            .get_or_init(|| async {
                let answer = projects::read_changes(&path).await;
                self.changing.lock().remove(&path);
                answer
            })
            .await;
        answer.clone()
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        macro_rules! answer {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.answer($name, move |$call| $body);
            }};
        }
        macro_rules! call {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.call($name, move |$call| {
                    let $me = $me.clone();
                    async move { $body }
                });
            }};
        }

        // ── folders ──

        call!("listFolders", |me, call| me.folders.list(call.args.0.first()).await);
        call!("addProjectFolder", |me, call| {
            let (path, _) = me.folders.allowed(call.args.at(0)).await?;
            let id = projects::add(&mut call.ws.write(), &Value::from(path.to_string_lossy().into_owned()), None, now_ms())?;
            Ok(Value::from(id))
        });
        call!("addProject", |_me, call| {
            let chosen = call.ws.host.choose_open(json!({ "title": "Choose a project folder", "properties": ["openDirectory", "createDirectory"] })).await?;
            let Some(paths) = chosen else { return Ok(Value::Null) };
            let first = paths.first().map_or(Value::Null, |path| Value::from(path.to_string_lossy().into_owned()));
            Ok(Value::from(projects::add(&mut call.ws.write(), &first, None, now_ms())?))
        });

        // ── projects ──

        answer!("renameProject", |me, call| {
            projects::rename(&mut call.ws.write(), &me.busy(), &me.others, texts(call, 0), call.args.at(1))?;
            nothing()
        });
        answer!("removeProject", |me, call| {
            let id = texts(call, 0).to_owned();
            // The project's notes stay only on their tasks.
            let facts = Facts::new(&call.ws.read(), None);
            projects::remove(&mut call.ws.write(), &me.busy(), &me.others, &id)?;
            me.notes.remove_project(&call.ws, &facts, &id)?;
            (me.others.recheck_access)();
            nothing()
        });
        answer!("editProjectFolder", |me, call| projects::edit_folder(
            &mut call.ws.write(),
            &me.busy(),
            &me.others,
            texts(call, 0),
            call.args.at(1),
            call.args.at(2)
        ));
        answer!("chatProjectFolder", |_me, call| {
            let state = call.ws.read();
            let chat = rules::chat(&state, texts(call, 0))?;
            Ok(rules::folder_for(&state, chat).map_or(Value::Null, |path| Value::from(path.to_string_lossy().into_owned())))
        });
        answer!("setChatFolder", |me, call| {
            let changed = {
                let mut state = call.ws.write();
                let chat = rules::chat(&state, texts(call, 0))?;
                if chat.project_id.as_deref().is_none_or(str::is_empty) {
                    return Err(Error::new("Choose a project first."));
                }
                let (project, mode) = (Value::from(chat.project_id.clone()), chat.mode.clone().map(Value::from));
                let folder = if call.args.at(1).is_null() { Value::Null } else { call.args.at(1).clone() };
                projects::set_chat_project(&mut state, &me.busy(), &me.others, texts(call, 0), &project, mode.as_ref(), Some(&folder), now_ms())?
            };
            if changed {
                (me.others.recheck_access)();
            }
            nothing()
        });
        call!("cloneProjectRepository", |me, call| {
            let (id, data) = (call.args.at(2).clone(), call.args.at(3).clone());
            let ws = call.ws.clone();
            let made = clone_project_repository(call.args.at(0), call.args.text(1), |folder| {
                let folder = Value::from(folder.to_string_lossy().into_owned());
                let mut state = ws.write();
                if !bk_base::json::truthy(&id) {
                    let mut fields = Map::new();
                    for key in ["name", "description"] {
                        if let Some(held) = data.as_object().and_then(|map| map.get(key)) {
                            fields.insert(key.to_owned(), held.clone());
                        }
                    }
                    fields.insert("folder".into(), folder);
                    return Ok(Value::from(projects::create(&mut state, Some(&Value::Object(fields)), now_ms())?));
                }
                projects::edit_folder(&mut state, &me.busy(), &me.others, id.as_str().unwrap_or_default(), &Value::from("add"), &folder)?;
                Ok(id.clone())
            })
            .await?;
            Ok(made)
        });
        answer!("createGroupChat", |_me, call| {
            let Some(ids) = call.args.at(0).as_array() else { return Err(Error::new("Choose each bot once.")) };
            // A title that is no text breaks `title?.trim()` of the JavaScript.
            if !matches!(call.args.at(1), Value::Null | Value::String(_)) {
                return Err(Error::new("title?.trim is not a function"));
            }
            let chat = projects::new_group_chat(&call.ws.read(), ids, call.args.text(1), now_ms())?;
            let id = chat.id.clone();
            call.ws.write().add_chat(chat);
            Ok(Value::from(id))
        });
        answer!("setChatProject", |me, call| {
            let changed = {
                let mut state = call.ws.write();
                let given = |index: usize| call.args.0.get(index);
                projects::set_chat_project(&mut state, &me.busy(), &me.others, texts(call, 0), call.args.at(1), given(2), given(3), now_ms())?
            };
            if changed {
                (me.others.recheck_access)();
            }
            nothing()
        });
        call!("projectChanges", |me, call| {
            let path = projects::folder_of(&call.ws.read(), texts(&call, 0), call.args.at(1))?;
            me.changes(path).await
        });
        call!("projectDiff", |_me, call| {
            let path = projects::folder_of(&call.ws.read(), texts(&call, 0), call.args.at(2))?;
            projects::read_diff(&path, call.args.at(1)).await
        });
        call!("projectCommit", |_me, call| {
            let path = projects::folder_of(&call.ws.read(), texts(&call, 0), call.args.at(2))?;
            Ok(Value::from(projects::commit(&path, call.args.at(1)).await?))
        });
        call!("revealProject", |_me, call| {
            let folder = projects::folder_of(&call.ws.read(), texts(&call, 0), call.args.at(1))?;
            // Opening a folder that is an app (or another bundle) would start it: such a folder is shown in its place.
            if folder.extension().is_some_and(|extension| !extension.is_empty()) && folder.join("Contents").exists() {
                call.ws.host.show_in_folder(&folder.to_string_lossy())?;
                return nothing();
            }
            call.ws.host.open_path(&folder.to_string_lossy()).await?;
            nothing()
        });
        answer!("createProject", |_me, call| { Ok(Value::from(projects::create(&mut call.ws.write(), call.args.0.first(), now_ms())?)) });
        answer!("updateProject", |me, call| {
            projects::update(&mut call.ws.write(), &me.busy(), &me.others, texts(call, 0), call.args.0.get(1))?;
            nothing()
        });
        call!("chooseProjectFolder", |me, call| {
            let chosen =
                call.ws.host.choose_open(json!({ "title": "Choose a folder for this project", "properties": ["openDirectory", "createDirectory"] })).await?;
            let Some(first) = chosen.and_then(|paths| paths.into_iter().next()) else { return Ok(Value::Null) };
            let path = Value::from(first.to_string_lossy().into_owned());
            let mut state = call.ws.write();
            if bk_base::json::truthy(call.args.at(1)) {
                projects::edit_folder(&mut state, &me.busy(), &me.others, texts(&call, 0), &Value::from("add"), &path)?;
            } else {
                projects::update(&mut state, &me.busy(), &me.others, texts(&call, 0), Some(&json!({ "folder": path })))?;
            }
            Ok(path)
        });
        answer!("startProjectChat", |me, call| {
            let (id, recheck) = {
                let mut state = call.ws.write();
                projects::start_chat(&mut state, &me.busy(), &me.others, call.args.at(0), call.args.at(1), call.args.0.get(2), call.args.0.get(3), now_ms())?
            };
            if recheck {
                (me.others.recheck_access)();
            }
            call.ws.engine().prepare_project(&call.ws, &id);
            Ok(Value::from(id))
        });

        // ── jobs ──

        call!("projectJobSetup", |me, call| Ok(me.jobs.setup_of(texts(&call, 0), call.args.0.get(1)).await?.to_value()));
        call!("approveJobSetup", |me, call| Ok(Value::from(me.jobs.approve_setup(texts(&call, 0), call.args.0.get(1), call.args.at(2)).await?)));
        call!("startProjectJob", |me, call| {
            let options = project_prompt_options(call.args.0.get(1))?;
            Ok(Value::Array(me.jobs.start(texts(&call, 0), &options, None).await?.into_iter().map(Value::from).collect()))
        });
        call!("projectJobStatus", |me, call| me.jobs.status(texts(&call, 0)).await);
        call!("bringInJob", |me, call| me.jobs.bring_in(texts(&call, 0), call.args.0.get(1)).await);
        call!("catchUpJob", |me, call| {
            me.jobs.catch_up(texts(&call, 0), None).await?;
            nothing()
        });
        call!("removeJobWorktree", |me, call| {
            me.jobs.remove_worktree(texts(&call, 0)).await?;
            nothing()
        });
        answer!("startJobTurn", |me, call| {
            me.jobs.start_turn(texts(call, 0), None)?;
            nothing()
        });

        // ── artifacts ──

        answer!("addProjectArtifact", |me, call| {
            let list = projects::add_artifact(&mut call.ws.write(), &me.others, texts(call, 0), call.args.at(1), false, false)?;
            Ok(Value::Array(list.into_iter().map(Value::from).collect()))
        });
        answer!("removeProjectArtifact", |me, call| {
            let list = projects::remove_artifact(&mut call.ws.write(), &me.others, texts(call, 0), call.args.at(1))?;
            Ok(Value::Array(list.into_iter().map(Value::from).collect()))
        });
        answer!("projectArtifacts", |me, call| projects::artifacts(&mut call.ws.write(), &me.others, texts(call, 0)));

        // ── notes ──

        answer!("projectNotebook", |me, call| {
            let (project, facts) = {
                let state = call.ws.read();
                (Self::project(&state, texts(call, 0))?, Facts::new(&state, None))
            };
            me.notes.notebook(&call.ws, &facts, &*me.others.wiki, &project, call.args.0.get(1))
        });
        answer!("saveProjectNote", |me, call| {
            let (project, facts) = {
                let state = call.ws.read();
                (Self::project(&state, texts(call, 0))?, Facts::new(&state, None))
            };
            me.notes.save_for_owner(&call.ws, &facts, &project, call.args.at(1))
        });
        answer!("resolveProjectNote", |me, call| {
            let (project, facts) = {
                let state = call.ws.read();
                (Self::project(&state, texts(call, 0))?, Facts::new(&state, None))
            };
            me.notes.resolve_for_owner(&call.ws, &facts, &project, call.args.at(1), call.args.at(2))
        });
        answer!("deleteNote", |me, call| Ok(me.notes.remove(&call.ws, call.args.at(0))?.at("id").clone()));

        // ── to-dos and access ──

        answer!("addTodo", |me, call| Ok(projects::add_todo(&mut call.ws.write(), &me.others, texts(call, 0), call.args.at(1), now_ms())?.at("id").clone()));
        answer!("updateTodo", |me, call| {
            projects::update_todo(&mut call.ws.write(), &me.others, texts(call, 0), texts(call, 1), call.args.0.get(2), now_ms())?;
            nothing()
        });
        answer!("deleteTodo", |me, call| {
            projects::delete_todo(&mut call.ws.write(), &me.others, texts(call, 0), texts(call, 1))?;
            nothing()
        });
        answer!("moveTodo", |_me, call| {
            projects::move_todo(&mut call.ws.write(), texts(call, 0), texts(call, 1), call.args.at(2))?;
            nothing()
        });
        answer!("setBotAccess", |me, call| {
            {
                let mut state = call.ws.write();
                rules::bot(&state, texts(call, 0))?;
                let access = rules::access_field(&state, call.args.at(1))?;
                if let Some(bot) = state.bot_mut(texts(call, 0)) {
                    bot.extra.put("access", access);
                }
            }
            (me.others.recheck_access)();
            nothing()
        });

        // ── a project's own chat and its coordinator ──

        answer!("projectChat", |_me, call| Ok(Value::from(projects::project_chat(&mut call.ws.write(), texts(call, 0), call.args.at(1), now_ms())?)));
        answer!("setProjectCoordinator", |me, call| me.coordinator.set(texts(call, 0), call.args.at(1)));
        answer!("projectBrief", |me, call| me.coordinator.brief(texts(call, 0)));
        answer!("setProjectBrief", |me, call| me.coordinator.set_brief(texts(call, 0), call.args.at(1), "person"));
        answer!("projectThreadStatus", |me, call| me.coordinator.status(texts(call, 0)));
        call!("testProjectRouting", |me, call| {
            let model = Some(call.args.at(2)).filter(|model| bk_base::json::truthy(model));
            me.coordinator.test_route(texts(&call, 0), call.args.at(1), model).await
        });
        call!("startProjectThread", |me, call| {
            let options = project_prompt_options(call.args.0.get(1))?;
            let place = match options.as_object().and_then(|map| map.get("where")) {
                None => None,
                Some(held) => Some(held.as_str().unwrap_or("\u{0}")),
            };
            let started = Started { by: "person".into(), ..Started::default() };
            let found = me
                .coordinator
                .start_thread(texts(&call, 0), options.text("botId").unwrap_or_default(), options.at("prompt"), place, options.text("title"), &started, None)
                .await?;
            let Thread::Started(result) = found else { return Ok(json!({})) };
            let mut out = Map::new();
            for key in ["chatId", "where"] {
                if let Some(held) = result.as_object().and_then(|map| map.get(key)) {
                    out.insert(key.to_owned(), held.clone());
                }
            }
            if let Some(branch) = result.filled("branch") {
                out.insert("branch".into(), branch.into());
            }
            Ok(Value::Object(out))
        });

        // ── a channel's shared work ──

        // The person goes last. A paired device can't name who they are: only this computer's own callers can.
        fn by(call: &Call, index: usize) -> String {
            let named = call.args.text(index).filter(|_| call.caller.is_local());
            named.unwrap_or(&call.caller.person).to_owned()
        }
        call!("channelWork.repositories", |me, call| Ok(me.channels.repos.available(&call.ws).await));
        answer!("channelWork.grow", |me, call| Ok(Value::from(me.channels.grow(&call.ws, texts(call, 0))?)));
        answer!("channelWork.update", |me, call| me.channels.update(&call.ws, texts(call, 0), call.args.at(1), call.args.at(2), &by(call, 3)));
        answer!("channelWork.saveGoal", |me, call| {
            let author = channel_work::person(&call.ws.team(), &by(call, 2));
            me.channels.save_goal(&call.ws, texts(call, 0), call.args.at(1), author)
        });
        answer!("channelWork.removeGoal", |me, call| {
            let base = call.args.0.get(2).filter(|base| !base.is_null());
            me.channels.remove_goal(&call.ws, texts(call, 0), call.args.at(1), base, &by(call, 3))
        });
        answer!("channelWork.saveBrief", |me, call| me.channels.save_brief(&call.ws, texts(call, 0), call.args.at(1), call.args.0.get(2)));
        answer!("channelWork.history", |_me, call| Ok(Value::Array(channel_work::history(&call.ws.read(), texts(call, 0))?)));
        answer!("channelWork.restore", |me, call| me.channels.restore(&call.ws, texts(call, 0), call.args.at(1)));
        call!("channelWork.attachRepo", |me, call| me.channels.attach_repo(&call.ws, texts(&call, 0), call.args.at(1)).await);
        answer!("channelWork.detachRepo", |me, call| me.channels.detach_repo(&call.ws, texts(call, 0)));
        call!("channelWork.syncRepo", |me, call| me.channels.sync_repo(&call.ws, texts(&call, 0), call.args.at(1) == &Value::Bool(true)));
        call!("channelWork.resolveConflict", |me, call| me.channels.resolve_conflict(&call.ws, texts(&call, 0), texts(&call, 1)));

        // ── pull requests (link/server.mjs) ──

        call!("link.pullRequest", |me, call| Ok(me.pull_requests.panel(call.args.at(0), false).await));
        call!("link.pullRequestDiff", |me, call| Ok(me.pull_requests.panel(call.args.at(0), true).await));
        call!("link.pullRequests", |me, call| Ok(me.pull_requests.lookup(&call.ws, call.args.at(0), call.args.at(1)).await));

        // ── what the apps are shown, what the bots are told, what they can use ──

        let (others, repos) = (self.others.clone(), self.channels.repos.clone());
        registry.show("projects", &["projects", "chats", "bots", "channelSync"], move |_ws, state| {
            let mut shown = projects::listed(state, &others);
            repos.show(state, &mut shown);
            shown
        });
        registry.says("project", |prompting: &Prompting| {
            let people = prompting.ws.people(prompting.state);
            let grants = people.grants(prompting.chat, prompting.sender);
            if !grants.project(prompting.chat.project_id.as_deref()) {
                return String::new();
            }
            projects::context(prompting.state, prompting.chat, prompting.bot, grants.is_member())
        });
        let me = self.clone();
        registry.says("notes", move |prompting: &Prompting| {
            let facts = Facts::new(prompting.state, Some(prompting.bot));
            me.notes.context(&facts, prompting.chat, rules::project_of(prompting.state, prompting.chat), &prompting.bot.id)
        });
        let me = self.clone();
        registry.adds("noteHandoff", move |sending| me.note_handoff(sending));
        registry.tools(ProjectTools::new(self.others.clone(), self.channels.repos.clone()));
        registry.tools(Arc::new(ChannelTools(self.channels.clone())));
        registry.tools(self.coordinator.clone());
        registry.tools(Arc::new(NoteTools { notes: self.notes.clone() }));
        registry.tools(InboxTools::new(self.others.board.clone()));
    }

    /// What a project's notebook says now, with the owner's first message in a session of its chat.
    fn note_handoff(&self, sending: &Sending) -> String {
        let (ws, turn) = (sending.ws, sending.turn);
        let (facts, project) = {
            let state = ws.read();
            let Some(bot) = state.bot(sending.bot) else { return String::new() };
            let people = ws.people(&state);
            // A run of a task, a routine, a workflow or an alert has its own words for what it starts from.
            let work = ["taskId", "taskReviewId", "reaction", "workflowRunId", "proactive", "coordinatorWake", "inbox"];
            let asked = |run: &Run| run.panel_id.is_none() && run.field("scheduleId").is_null() && !work.iter().any(|key| json::truthy(&run.field(key)));
            let owns = |chat: &Chat| people.is_owner_only(chat) && !people.access(chat, &turn.sender).member;
            if !turn.run(&state, asked).unwrap_or(false) || !turn.see(&state, owns) {
                return String::new();
            }
            let project = turn.see(&state, |chat| chat.project_id.as_deref().and_then(|id| state.doc(Docs::Projects, id)).cloned());
            if project.is_none() || !["always", "deferred"].contains(&ws.policy().of(ws, &state, turn, sending.bot, "note_list", Some("notes"))) {
                return String::new();
            }
            (Facts::new(&state, Some(bot)), project)
        };
        self.notes.handoff(ws, &facts, &turn.chat_id, project.as_ref(), sending.bot, sending.session).unwrap_or_default()
    }

    /// The same checks the Link makes before a call from a paired device goes on: a folder in the
    /// arguments must be one the folder browser could have shown.
    pub async fn device_args(&self, name: &str, args: &[Value]) -> Result<Vec<Value>> {
        device_args(&self.folders, name, args).await
    }

    /// Whether the app tells apps what it can do: every call of the capability is there.
    pub fn capabilities(registry: &Registry) -> Vec<&'static str> {
        let has_all = |calls: &[&str]| calls.iter().all(|call| registry.has(call));
        let mut out = Vec::new();
        if has_all(&["editProjectFolder", "setChatFolder", "chatProjectFolder"]) {
            out.push("project-folders-v1");
        }
        if registry.has("cloneProjectRepository") {
            out.push("project-clone-v1");
        }
        if has_all(&crate::jobs::JOB_CALLS) {
            out.push(PROJECT_JOBS);
        }
        if registry.has("updateProject") {
            out.push("project-mode-v1");
        }
        if registry.has("projectChat") {
            out.push("project-chat-v1");
        }
        if has_all(&crate::coordinator::COORDINATOR_CALLS) {
            out.push(PROJECT_COORDINATOR);
        }
        out
    }
}

impl Feature for ProjectsFeature {
    fn migrate(&self, state: &mut State) {
        let now = now_ms();
        for project in state.docs_mut(Docs::Projects) {
            projects::migrate_project(project, now);
        }
        // A bot made before access control has the default grant.
        let ids: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
        for id in ids {
            let Some(bot) = state.bot_mut(&id) else { continue };
            let held = bot.extra.at("access").clone();
            let list = held.at("projects").as_array().cloned().unwrap_or_default();
            bot.extra.put("access", json!({ "all": held.at("all") == &Value::Bool(true), "projects": list }));
        }
    }

    fn start(&self, ws: &Arc<Workspace>) {
        self.channels.repos.arm(ws);
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, state: &mut State, chats: &[String]) {
        // A job's worktree goes with its chat; its branch stays.
        for id in chats {
            if let Some(job) = state.chat(id).map(|chat| chat.extra.at("job").clone()).filter(|job| job.is_object()) {
                self.jobs.forget(&job);
            }
            channel_work::forget_chat(state, id);
        }
    }
}

impl Projects for ProjectsFeature {
    fn leads_channel(&self, state: &State, bot: &str) -> Option<String> {
        channel_work::leads(state, bot)
    }

    fn coordinator(&self, state: &State, project: &Value) -> Option<String> {
        self.coordinator.coordinator_of(state, project)
    }

    fn wants_route(&self, state: &State, team: &Value, project: &Value, prompt: &str, author: Option<&Map>) -> bool {
        self.coordinator.wants_route(state, team, project, prompt, author)
    }

    fn is_busy(&self, chat: &str) -> bool {
        self.jobs.is_busy(chat)
    }

    fn instructions(&self, state: &State, bot: &bk_state::Bot, chat: &bk_state::Chat) -> String {
        self.coordinator.instructions(state, bot, chat)
    }

    fn model_for(&self, state: &State, project: Option<&Value>, bot: &str, inherited: Option<&Value>) -> Option<Value> {
        self.coordinator.default_model(state, project, bot, inherited)
    }

    fn matches_wake(&self, state: &State, chat: &bk_state::Chat, bot: &str, origin: Option<&bk_base::Map>) -> bool {
        self.coordinator.wake_matches(state, chat, bot, origin)
    }

    fn wake_note(&self) -> &'static str {
        crate::coordinator::COORDINATOR_WAKE_NOTE
    }

    /// Asks the project's decision model who answers this turn, then hands the turn to that bot.
    /// Any failure leaves it with the coordinator, as with routing off.
    fn route(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, prompt: &str) -> BoxFuture<()> {
        let (coordinator, others, ws, turn, prompt) = (self.coordinator.clone(), self.others.clone(), ws.clone(), turn.clone(), prompt.to_owned());
        Box::pin(async move {
            let project = {
                let mut state = ws.write();
                turn.change_run(&mut state, |run| run.extra.shift_remove("routePending"));
                turn.see(&state, |chat| rules::project_of(&state, chat).and_then(|project| project.text("id")).map(str::to_owned))
            };
            let Some(project) = project else { return };
            let found = coordinator.route(&ws, &project, &turn.chat_id, &prompt, Some(&turn.run_id), turn.sender.author.as_ref()).await;
            let Some(found) = found else { return };
            if !turn.is_live() || ws.is_closing() {
                return;
            }
            let routed = {
                let mut state = ws.write();
                turn.change_run(&mut state, |run| run.extra.put("routing", found.routing.clone()));
                let current = turn.run(&state, |run| run.extra.at("agent").text("botId").map(str::to_owned)).flatten();
                let mut moved = false;
                if current.as_deref() != Some(found.bot_id.as_str()) {
                    if projects::project_agent(&mut state, &turn.chat_id, &found.bot_id).is_ok() {
                        let bot = found.bot_id.clone();
                        turn.change_run(&mut state, |run| run.extra.put("agent", json!({ "botId": bot })));
                        let run_id = turn.run_id.clone();
                        if let Some(chat) = state.chat_mut(&turn.chat_id) {
                            chat.extra.put("lastAgent", found.bot_id.as_str());
                            if let Some(message) =
                                chat.messages.find_mut(|message| message.role == "user" && message.run_id.as_deref() == Some(run_id.as_str()))
                            {
                                message.extra.put("agent", json!({ "botId": found.bot_id }));
                            }
                        }
                        turn.state().live.speaker = Some(found.bot_id.clone());
                        moved = true;
                    } else {
                        // The bot lost access in between: the coordinator answers.
                        let mut routing = found.routing.clone();
                        routing.put("botId", current.map_or(Value::Null, Value::from));
                        routing.put("specialist", false);
                        routing.put("reason", "error");
                        turn.change_run(&mut state, |run| run.extra.put("routing", routing));
                    }
                }
                let routing = turn.run(&state, |run| run.extra.at("routing").clone()).unwrap_or_default();
                let run_id = turn.run_id.clone();
                if let Some(trace) = trace_of(&routing)
                    && let Some(chat) = state.chat_mut(&turn.chat_id)
                    && let Some(message) = chat.messages.find_mut(|message| message.role == "user" && message.run_id.as_deref() == Some(run_id.as_str()))
                {
                    message.extra.put("routed", trace);
                }
                moved
            };
            // The Coordinator's triage turn is avoided: the saving belongs on the decision call.
            if routed
                && found.routing.at("specialist") == &Value::Bool(true)
                && found.coordinator_id.is_some()
                && let Some(call) = &found.call_id
            {
                others.decisions.mark_avoided(call, None);
            }
        })
    }
}

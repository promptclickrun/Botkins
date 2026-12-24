//! Seeing what the other bots are doing, and sending them a live update.
//!
//! Follows active-work.mjs. A bot in a private owner chat can list the teammates' work that runs
//! now (only a category as its label, never a step's text) and send one run an update. Neither the
//! handles nor the receipts of a retried call live in the snapshot: a replaced turn loses both, even
//! when recovery reuses its run id. A handle belongs to one caller.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Error, Json, Result, Value, js, json, uuid};
use bk_core::{Answer, Tool, Turn, Use, Workspace, people::agent_text, rules};
use bk_state::{Bot, Chat, Doc, Run, State};
use bk_talk::tool_kind::tool_kind;
use parking_lot::Mutex;
use tokio::sync::OnceCell;

use crate::{Hub, port::LiveUpdate, text::sha256_hex};

const UNAVAILABLE: &str = "This work is no longer available to you. Check active_work again.";
/// How long a live update may be.
const MAX_UPDATE: usize = 4000;

fn is_on(setting: bool) -> bool {
    setting
}

/// Only a fixed category is shared. A step's display label can contain a filename or query.
fn topic_of(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "command" => "Command",
        "read" => "File review",
        "write" => "File creation",
        "edit" => "File editing",
        "search-files" => "File search",
        "web" | "web-page" => "Web research",
        "plan" => "Planning",
        _ => return None,
    })
}

/// Who a turn is, when it may take part in live updates at all.
struct Participant {
    person: String,
    bot: Bot,
}

/// Whether this turn is one that can see or be seen: a private owner chat turn, started by its owner,
/// that no machine or other person drives. Only the window and paired devices mark a person's send;
/// an absence of automation flags alone isn't evidence, since internal continuations also have no
/// author.
fn participant(ws: &Arc<Workspace>, hub: &Hub, state: &State, chat: &Chat, active: &Arc<Turn>, board: bool) -> Option<Participant> {
    let run = active.run(state, Run::clone)?;
    let held = ws.active.get(&chat.id)?;
    if run.id.is_empty() || ws.is_closing() || !Arc::ptr_eq(&held, active) || run.chat_id != chat.id || run.status != "Working" {
        return None;
    }
    let more = |key: &str| active.state().more.get(key).is_some_and(bk_base::json::truthy);
    let (stopped, ended) = {
        let held = active.state();
        (held.stopped, held.ended)
    };
    let origin = crate::children::origin_of(&active.sender, Some(&Value::Object(run.to_map())));
    if more("readOnlyWorker")
        || chat.extra.truthy("readOnlyWorker")
        || stopped
        || ended
        || active.cancel.is_cancelled()
        || active.child_id.is_some()
        || chat.extra.truthy("subagent")
        || more("routerSandbox")
        || more("summarizing")
        || more("script")
        || !active.sender.also.is_empty()
        || origin.is_some()
        || chat.archived == Some(true)
        || chat.extra.truthy("channel")
        || chat.extra.truthy("temporary")
        || chat.extra.truthy("helper")
        || chat.extra.truthy("hostDispatch")
        || chat.extra.truthy("isolated")
        || !chat.extra.list("invited").is_empty()
        || chat.extra.truthy("group")
        || rules::is_group(chat)
        || chat.panel_id.is_some()
        || chat.extra.truthy("scheduleId")
        || chat.workflow_id.is_some()
        || bk_core::people::is_routine_chat(chat)
        || run.extra.get("scheduleId").is_some_and(|id| !id.is_null())
        || run.extra.truthy("routineId")
        || run.extra.truthy("workflowId")
        || run.workflow_run_id.is_some()
        || run.panel_id.is_some()
        || run.extra.truthy("reaction")
        || run.extra.truthy("childOf")
        || run.extra.truthy("proactive")
        || run.extra.at("recovery").truthy("proactiveCheck")
        || run.extra.truthy("taskReviewId")
        || run.extra.truthy("internal")
        || run.extra.truthy("stopRequested")
    {
        return None;
    }
    if !board
        && (run.extra.at("allowScript") != &Value::Bool(true)
            || active.sender.from.is_some()
            || more("unattended")
            || run.extra.truthy("unattended")
            || run.task_id.is_some()
            || run.extra.truthy("chatTaskId")
            || chat.task_id.is_some()
            || chat.extra.truthy("job"))
    {
        return None;
    }
    let person = active.sender.member().unwrap_or("owner").to_owned();
    let starter = chat.created_by.clone().unwrap_or_else(|| "owner".into());
    if person != starter || (board && person != "owner") {
        return None;
    }
    let people = ws.people(state);
    let roster = people.chat(&chat.id);
    if !roster.invited.is_empty() || (!roster.created_by.is_empty() && roster.created_by != person) {
        return None;
    }
    let bot = state.bot(&chat.bot_id)?.clone();
    if bot.extra.flag("teamwork") == Some(false)
        || bot.hidden == Some(true)
        || bot.created_by.as_deref().is_some_and(|by| !by.is_empty() && by != "owner" && by != person)
    {
        return None;
    }
    let grants = people.grants(chat, &active.sender);
    if grants.is_isolated()
        || !grants.bot(&bot.id)
        || !grants.can("agents", "chat")
        || !grants.can("chats", "view")
        || chat.project_id.as_deref().is_some_and(|project| {
            !grants.can("projects", "view")
                || !grants.project(Some(project))
                || state.doc(bk_state::Docs::Projects, project).is_none_or(|project| !rules::can_use_project(state, &bot, project))
        })
    {
        return None;
    }
    if hub.ports.hooks.family_off(state, &bot.id, "teamwork") {
        return None;
    }
    Some(Participant { person, bot })
}

fn filter_text(value: &Value, field: &str) -> Result<String> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) if !js::trim(text).is_empty() && js::len(text) <= 200 => Ok(js::trim(text).to_lowercase()),
        _ => Err(Error::new(format!("Use a short {field} name."))),
    }
}

/// What a caller keeps about one target turn: its handles and the receipts of updates it sent.
#[derive(Default)]
struct Entry {
    run: String,
    bot: String,
    project: Option<String>,
    board: Option<Value>,
    handles: HashMap<usize, String>,
    receipts: HashMap<String, Arc<OnceCell<Result<String>>>>,
}

#[derive(Default)]
struct Turns(Mutex<Option<Entry>>);

/// One teammate's work that can be seen from here.
struct Target {
    active: Arc<Turn>,
    chat: Chat,
    board: Option<Value>,
    bot: Bot,
    can_send: bool,
    steerable: bool,
    row: Value,
}

/// The caller of the tools, when it may use them.
struct Source {
    bot: Bot,
    person: String,
    send: bool,
    team: Vec<Bot>,
    turn: Arc<Turn>,
}

impl Hub {
    fn active_source(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Option<Source> {
        let state = ws.read();
        if !crate::teamwork::teamwork_enabled(&state) {
            return None;
        }
        let chat = state.chat(&turn.chat_id)?.clone();
        let bot = state.bot(&turn.bot_id)?.clone();
        if chat.bot_id != bot.id || turn.run_id.is_empty() {
            return None;
        }
        let allows = |name: &str| is_on(self.ports.hooks.allows(ws, &state, turn, name));
        if !allows("active_work") {
            return None;
        }
        let me = participant(ws, self, &state, &chat, turn, false)?;
        let team = self.roster(ws, &state, &me.bot, &chat, Some(turn));
        let grants_chat = ws.people(&state).grants(&chat, &turn.sender).can("chats", "control");
        Some(Source { bot: me.bot, person: me.person, send: grants_chat && allows("work_interject"), team, turn: turn.clone() })
    }

    /// Everything the source may see: other private chat turns of its teammates, and the Board's tasks that run now.
    fn active_targets(self: &Arc<Self>, ws: &Arc<Workspace>, source: &Source) -> Vec<Target> {
        let state = ws.read();
        let mut found = Vec::new();
        let people = ws.people(&state);
        let grants = people.grants(state.chat(&source.turn.chat_id).unwrap_or(&Chat::default()), &source.turn.sender);
        let allows = |name: &str| self.ports.hooks.allows(ws, &state, &source.turn, name);
        for active in ws.active.all() {
            if Arc::ptr_eq(&active, &source.turn) {
                continue;
            }
            let Some(chat) = state.chat(&active.chat_id).cloned() else { continue };
            if !source.team.iter().any(|b| b.id == chat.bot_id) {
                continue;
            }
            let Some(run) = active.run(&state, Run::clone) else { continue };
            let task_id = run.task_id.clone().or_else(|| run.extra.filled("chatTaskId").map(str::to_owned));
            let Some(target) = participant(ws, self, &state, &chat, &active, task_id.is_some()) else { continue };
            if target.person != source.person {
                continue;
            }
            let mut board: Option<Value> = None;
            if let Some(task_id) = &task_id {
                let task = state.doc(bk_state::Docs::Tasks, task_id).cloned();
                let Some(task) = task else { continue };
                let live = self.ports.board.active_task_chat(ws, &state, &task);
                if task.text("runId") != Some(run.id.as_str())
                    || !live.is_some_and(|live| Arc::ptr_eq(&live, &active))
                    || !grants.task(&task)
                    || !allows("task_list")
                    || !self.ports.board.can_interject(&state, &json!({"kind": "bot", "id": source.bot.id}), &task)
                {
                    continue;
                }
                board = Some(task);
            }
            let project_id = board.as_ref().and_then(|task| task.filled("projectId").map(str::to_owned)).or_else(|| chat.project_id.clone());
            let project = project_id.as_deref().and_then(|id| state.doc(bk_state::Docs::Projects, id).cloned());
            if chat.project_id.is_some() && chat.project_id != project_id {
                continue;
            }
            if let Some(id) = &project_id {
                let Some(project) = &project else { continue };
                if !grants.can("projects", "view")
                    || !grants.project(Some(id))
                    || !rules::can_use_project(&state, &source.bot, project)
                    || !rules::can_use_project(&state, &target.bot, project)
                {
                    continue;
                }
            }
            let can_send = source.send && (board.is_none() || allows("task_interject"));
            let harness = active.state().more.get("harness").cloned().or_else(|| run.model.as_ref().and_then(|model| model.get("harness").cloned()));
            let kind = if board.is_some() { "Board task" } else { "Private chat" };
            let topic = run.steps.last().and_then(|step| step.name.as_deref()).and_then(tool_kind).and_then(topic_of);
            let mut row = json!({
                "bot": agent_text(Some(&target.bot.name), 60),
                "label": topic.map_or_else(|| kind.to_owned(), |topic| format!("{kind}: {topic}")),
            });
            if let Some(project) = &project {
                row.as_object_mut().map(|row| row.insert("project".into(), agent_text(project.text("name"), 100).into()));
            }
            let steerable = can_send
                && harness.is_some_and(|harness| bk_base::json::truthy(&harness))
                && !active.state().more.get("interruptsForSteering").is_some_and(bk_base::json::truthy)
                && self.ports.board.can_steer(&active);
            if let Some(row) = row.as_object_mut() {
                row.insert("status".into(), "working".into());
                row.insert("steerable".into(), steerable.into());
            }
            // Handles and receipts belong to the target turn, and are lost with it.
            let entry = active.parts.get_or_put(Turns::default);
            {
                let mut held = entry.0.lock();
                let stale =
                    held.as_ref().is_none_or(|held| held.run != run.id || held.bot != target.bot.id || held.project != project_id || held.board != board);
                if stale {
                    *held =
                        Some(Entry { run: run.id.clone(), bot: target.bot.id.clone(), project: project_id.clone(), board: board.clone(), ..Entry::default() });
                }
            }
            found.push(Target { active, chat, board, bot: target.bot, can_send, steerable, row });
        }
        found
    }

    /// One line the asker's prompt gets when teammates work now.
    pub fn active_hint(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> String {
        let Some(source) = self.active_source(ws, turn) else { return String::new() };
        let mut names: Vec<String> = Vec::new();
        for target in self.active_targets(ws, &source) {
            let name = target.row.text("bot").unwrap_or_default().to_owned();
            if !names.contains(&name) {
                names.push(name);
            }
        }
        if names.is_empty() {
            return String::new();
        }
        format!(
            "[Botkins: Active teammates: {}. Check active_work for current matches.{}]",
            names.join(", "),
            if source.send {
                " When asked, use work_interject for one clear match. Clarify ambiguous targets. If you notice related work yourself, only suggest combining it."
            } else {
                ""
            }
        )
    }

    /// `active_work` and `work_interject`, with the text the JavaScript has (`active_tools.json`).
    pub fn active_work_tools(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, catalog: bool) -> Vec<Tool> {
        let source = if catalog { None } else { self.active_source(ws, turn) };
        if !catalog && source.is_none() {
            return Vec::new();
        }
        let table: Vec<Value> = serde_json::from_str(include_str!("active_tools.json")).unwrap_or_default();
        let mut tools = Vec::new();
        for item in table {
            let name = item.text("name").unwrap_or_default().to_owned();
            if name == "work_interject" && !catalog && !source.as_ref().is_some_and(|source| source.send) {
                continue;
            }
            let hub = self.clone();
            let handler = name.clone();
            let tool = Tool::new(name.clone(), item.text("description").unwrap_or_default(), item.at("parameters").clone(), move |used: Use| {
                let (hub, handler) = (hub.clone(), handler.clone());
                async move { if handler == "active_work" { hub.active_lookup(&used).map(Answer::Text) } else { hub.interject(&used).await.map(Answer::Text) } }
            })
            .family("teamwork")
            .about("shortDescription", item.at("shortDescription").clone());
            tools.push(if item.at("readOnly") == &Value::Bool(true) { tool.reads() } else { tool.writes() });
        }
        tools
    }

    fn active_lookup(self: &Arc<Self>, used: &Use) -> Result<String> {
        let Some(sender) = self.active_source(&used.ws, &used.turn) else { return Err(Error::new(UNAVAILABLE)) };
        let args = &used.args;
        let name = filter_text(args.at("bot"), "bot")?.trim_start_matches('@').to_owned();
        if !args.at("bot").is_null() && name.is_empty() {
            return Err(Error::new("Use a teammate's name."));
        }
        let project = filter_text(args.at("project"), "project")?;
        let topic = filter_text(args.at("topic"), "topic")?;
        let mut work: Vec<Value> = Vec::new();
        for target in self.active_targets(&used.ws, &sender) {
            let row = &target.row;
            if !name.is_empty() && row.text("bot").unwrap_or_default().to_lowercase() != name {
                continue;
            }
            if !project.is_empty() && row.text("project").map(str::to_lowercase).as_deref() != Some(project.as_str()) {
                continue;
            }
            if !topic.is_empty() {
                let labels = [row.text("label").map(str::to_owned), row.text("project").map(str::to_owned), Some(agent_text(target.bot.role.as_deref(), 80))];
                if !labels.iter().flatten().any(|label| label.to_lowercase().contains(&topic)) {
                    continue;
                }
            }
            let handle = {
                let entry = target.active.parts.get_or_put(Turns::default);
                let mut held = entry.0.lock();
                let Some(entry) = held.as_mut() else { continue };
                entry.handles.entry(Arc::as_ptr(&used.turn) as usize).or_insert_with(uuid).clone()
            };
            let mut shown = row.as_object().cloned().unwrap_or_default();
            shown.insert("handle".into(), handle.into());
            work.push(Value::Object(shown));
        }
        Ok(crate::text::json_text(&json!({"work": work})))
    }

    async fn interject(self: &Arc<Self>, used: &Use) -> Result<String> {
        let text = used.args.text("message").filter(|text| !js::trim(text).is_empty());
        let handle = used.args.text("handle").unwrap_or_default().to_owned();
        let Some(text) = text.filter(|text| js::len(text) <= MAX_UPDATE) else {
            return Err(Error::new(format!("Write an update of up to {MAX_UPDATE} characters.")));
        };
        let text = text.to_owned();
        let resolve = {
            let (hub, ws, turn, handle) = (self.clone(), used.ws.clone(), used.turn.clone(), handle.clone());
            move || -> Option<(Target, Bot)> {
                let source = hub.active_source(&ws, &turn)?;
                if !source.send || handle.is_empty() {
                    return None;
                }
                let me = source.bot.clone();
                for target in hub.active_targets(&ws, &source) {
                    let known = {
                        let entry = target.active.parts.get_or_put(Turns::default);
                        let held = entry.0.lock();
                        held.as_ref().and_then(|held| held.handles.get(&(Arc::as_ptr(&turn) as usize)).cloned())
                    };
                    if target.can_send && known.as_deref() == Some(handle.as_str()) {
                        return Some((target, me));
                    }
                }
                None
            }
        };
        let Some((target, sender)) = resolve() else { return Err(Error::new(UNAVAILABLE)) };
        let key = format!("{}:{}", sender.id, sha256_hex(&text));
        let cell = {
            let entry = target.active.parts.get_or_put(Turns::default);
            let mut held = entry.0.lock();
            let Some(held) = held.as_mut() else { return Err(Error::new(UNAVAILABLE)) };
            held.receipts.entry(key.clone()).or_default().clone()
        };
        let forget = || {
            let entry = target.active.parts.get_or_put(Turns::default);
            if let Some(held) = entry.0.lock().as_mut() {
                held.receipts.remove(&key);
            }
        };
        if cell.initialized() {
            return cell.get().cloned().unwrap_or_else(|| Err(Error::new(UNAVAILABLE)));
        }
        if !target.steerable {
            return Err(Error::new("This turn does not support live updates right now. Nothing was queued."));
        }
        let allowed: Arc<dyn Fn() -> bool + Send + Sync> = {
            let target_active = target.active.clone();
            Arc::new(move || resolve().is_some_and(|(fresh, _)| Arc::ptr_eq(&fresh.active, &target_active) && fresh.steerable))
        };
        let from = json!({"kind": "bot", "botId": sender.id, "name": agent_text(Some(&sender.name), 60), "via": if target.board.is_some() { "task" } else { "teamwork" }});
        let board = target.board.as_ref().and_then(|task| task.filled("id")).map(str::to_owned);
        let update = LiveUpdate { chat: target.chat.id.clone(), text, expected: target.active.clone(), allowed, from, board };
        let result = cell
            .get_or_init(|| async {
                let result = self.ports.steering.steer(&used.ws, update).await;
                match result.text("reason") {
                    Some("error") => Err(Error::new("The harness did not confirm acceptance. Do not assume this update was read.")),
                    _ if result.at("steered") != &Value::Bool(true) => {
                        Err(Error::new(if result.text("reason") == Some("rejected") { "The harness did not accept this update." } else { UNAVAILABLE }))
                    }
                    _ => Ok(crate::text::json_text(&json!({"status": "accepted", "note": "Accepted for the next safe boundary. Reading is not confirmed."}))),
                }
            })
            .await
            .clone();
        if result.as_ref().is_err_and(|error| error.message() != "The harness did not confirm acceptance. Do not assume this update was read.") {
            forget();
        }
        result
    }
}

/// The active-work tools of a turn, for the registry.
pub struct ActiveWorkTools(pub Arc<Hub>);

impl bk_core::ToolSource for ActiveWorkTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        self.0.active_work_tools(ws, turn, false)
    }
}

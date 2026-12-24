//! The board at work: the state held for a moment, what is to be done after it is let go, and the
//! reads every part of the board shares (people, actors, history, relations between tasks).
//!
//! Follows the first half of desktop/desktop/tasks.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Event, Workspace};
use bk_state::{Docs, State};
use bk_team::task_roles::{self, Actor, TaskContext, normalize_actor};

use crate::{
    Tasks,
    text::MAX_HISTORY,
    util::{bot_name, find_task, id_of, is_bot, put_task, tasks},
};

/// What is done once the state is let go: events told and work started.
#[derive(Default)]
pub(crate) struct Fx {
    steps: Vec<Step>,
}

/// What a task of the board owes after the state is let go.
#[allow(clippy::type_complexity)]
enum Step {
    Tell(&'static str, Value),
    Do(Box<dyn FnOnce(&Arc<Tasks>) + Send>),
}

impl Fx {
    pub fn tell(&mut self, name: &'static str, about: Value) {
        self.steps.push(Step::Tell(name, about));
    }

    pub fn then(&mut self, work: impl FnOnce(&Arc<Tasks>) + Send + 'static) {
        self.steps.push(Step::Do(Box::new(work)));
    }

    pub fn is_empty(&self) -> bool {
        self.steps.is_empty()
    }

    /// Does it all, in order, with nothing held.
    pub fn run(self, tasks: &Arc<Tasks>, ws: &Arc<Workspace>) {
        for step in self.steps {
            match step {
                Step::Tell(name, about) => ws.tell(Event::Told { name, about }),
                Step::Do(work) => work(tasks),
            }
        }
    }
}

/// The state, held for a moment, with the board and what it will do afterwards.
pub(crate) struct Cx<'a> {
    pub ws: &'a Arc<Workspace>,
    pub st: &'a mut State,
    pub fx: &'a mut Fx,
    pub me: &'a Tasks,
}

/// Who a person is on this computer.
pub(crate) struct Person {
    pub id: String,
    pub name: String,
}

pub(crate) fn external_by_ref(principal: &str) -> String {
    format!("external:{principal}")
}

/// The principal of `{ kind: "external", id }` or `"external:<id>"`.
pub(crate) fn parse_external_by_ref(by: &Value) -> Option<String> {
    if by.text("kind") == Some("external")
        && let Some(id) = by.text("id").map(js::trim).filter(|id| !id.is_empty())
    {
        return Some(id.to_owned());
    }
    let id = by.as_str()?.strip_prefix("external:")?;
    Some(js::trim(id)).filter(|id| !id.is_empty()).map(str::to_owned)
}

/// `task.status === "working" && task.stoppedAt != null`, or blocked with the problem "Stopped".
pub(crate) fn task_stopped(task: &Value) -> bool {
    (task.text("status") == Some("working") && !task.at("stoppedAt").is_null())
        || (task.text("status") == Some("blocked") && task.text("problem") == Some("Stopped"))
}

impl Cx<'_> {
    // ── tasks ───────────────────────────────────────────────────────────────────────────────────

    pub fn all(&self) -> &[Value] {
        tasks(self.st)
    }

    /// A task by id, or the sentence that says there is none.
    pub fn get(&self, id: &Value) -> Result<Value> {
        self.all().iter().find(|task| task.at("id") == id).cloned().ok_or_else(|| Error::new("This task no longer exists."))
    }

    pub fn find(&self, id: &str) -> Option<Value> {
        find_task(self.st, id).cloned()
    }

    pub fn put(&mut self, task: &Value) {
        put_task(self.st, task);
    }

    pub fn tell(&mut self, name: &'static str, about: Value) {
        self.fx.tell(name, about);
    }

    pub fn is_bot(&self, id: &str) -> bool {
        is_bot(self.st, id)
    }

    pub fn bot_name(&self, id: &str) -> Option<String> {
        bot_name(self.st, id)
    }

    pub fn is_bot_creator(&self, created_by: &Value) -> bool {
        created_by.as_str().is_some_and(|id| !id.is_empty() && id != "person" && self.is_bot(id))
    }

    pub fn project(&self, id: Option<&str>) -> Option<Value> {
        id.filter(|id| !id.is_empty()).and_then(|id| self.st.doc(Docs::Projects, id)).cloned()
    }

    pub fn project_of(&self, task: &Value) -> Option<Value> {
        self.project(task.filled("projectId"))
    }

    pub fn settings(&self) -> &Value {
        self.st.settings()
    }

    pub fn closing(&self) -> bool {
        self.ws.is_closing()
    }

    // ── people and actors ───────────────────────────────────────────────────────────────────────

    /// Known people on this computer: "owner" plus every team member.
    pub fn people(&self) -> Vec<Person> {
        let team = self.ws.team();
        let listed = team.list("people");
        let read = |item: &Value| Person { id: item.text("id").unwrap_or_default().to_owned(), name: item.text("name").unwrap_or_default().to_owned() };
        if !listed.is_empty() {
            return listed.iter().map(read).collect();
        }
        std::iter::once(Person { id: "owner".into(), name: "Owner".into() }).chain(team.list("members").iter().map(read)).collect()
    }

    pub fn person_name(&self, id: &str) -> String {
        let people = self.people();
        if id.is_empty() || id == "person" || id == "owner" {
            return people.iter().find(|person| person.id == "owner").map_or("Owner".into(), |person| person.name.clone());
        }
        people.iter().find(|person| person.id == id).map_or(id.to_owned(), |person| person.name.clone())
    }

    /// A name for an actor: a bot's, an outside agent's or a person's.
    pub fn actor_label(&self, actor: &Value) -> Option<String> {
        let norm = normalize_actor(Some(actor), false, "actor").ok().flatten()?;
        Some(match norm.kind {
            "bot" => self.bot_name(&norm.id).unwrap_or(norm.id),
            "external" => self.me.links.external.name_of(&norm.id).unwrap_or(norm.id),
            _ => self.person_name(&norm.id),
        })
    }

    pub fn actor_name(&self, actor: &Actor) -> String {
        self.actor_label(&actor.to_value()).unwrap_or_else(|| actor.id.clone())
    }

    /// An actor checked against the known bots, team members and outside agents.
    pub fn check_actor(&self, actor: &Value, label: &str) -> Result<Option<Actor>> {
        let Some(norm) = normalize_actor(Some(actor), true, label)? else { return Ok(None) };
        match norm.kind {
            "bot" => {
                if !self.is_bot(&norm.id) {
                    return Err(Error::new("Unknown bot"));
                }
            }
            "external" => {
                if label == "orchestrator" {
                    return Err(Error::new("An external agent can be assigned to a task or review it, but cannot orchestrate tasks."));
                }
                if !self.me.links.external.enabled() {
                    return Err(Error::new("External agents are not configured on this computer."));
                }
                let found = self.me.links.external.find_principal(&norm.to_value(), false)?;
                return Ok(normalize_actor(Some(&found), false, "actor").ok().flatten());
            }
            _ => {
                if norm.id != "owner" && !self.people().iter().any(|person| person.id == norm.id) {
                    return Err(Error::new(format!("Unknown team member: {}", norm.id)));
                }
            }
        }
        Ok(Some(norm))
    }

    /// Runs `look` with what the role rules need to know about a task: its Epic and project, and which ids are bots.
    pub fn with_context<R>(&self, task: &Value, look: impl FnOnce(&TaskContext) -> R) -> R {
        with_context_in(self.st, task, look)
    }

    pub fn reviewers_of_task(&self, task: &Value) -> Vec<Actor> {
        self.with_context(task, |context| task_roles::task_reviewers(Some(task), context))
    }

    // ── what `by` stands for ────────────────────────────────────────────────────────────────────

    /// Who did it, as a history line says: `{ by, byName, byKind?, attribution? }`.
    pub fn actor_info(&self, by: &Value) -> Map {
        let mut out = Map::new();
        let named = |out: &mut Map, id: &str, name: &str| {
            out.insert("by".into(), id.into());
            out.insert("byName".into(), name.into());
        };
        if !crate::cx::truthy(by) || by.as_str() == Some("person") || by.as_str() == Some("owner") {
            named(&mut out, "person", "Person");
            return out;
        }
        if by.as_str() == Some("system") {
            named(&mut out, "system", "Botkins");
            return out;
        }
        if let Some(principal) = parse_external_by_ref(by) {
            let attribution = self.me.links.external.attribution_of(&principal);
            let name = attribution
                .as_ref()
                .and_then(|a| a.text("name").map(str::to_owned))
                .or_else(|| self.me.links.external.name_of(&principal))
                .unwrap_or_else(|| principal.clone());
            named(&mut out, &external_by_ref(&principal), &name);
            out.insert("byKind".into(), "external".into());
            if let Some(attribution) = attribution {
                out.insert("attribution".into(), attribution);
            }
            return out;
        }
        if by.is_object() && by.truthy("kind") {
            if by.text("kind") == Some("person") && by.text("id") == Some("owner") {
                named(&mut out, "person", "Person");
            } else {
                let id = by.text("id").unwrap_or_default();
                let name = self.actor_label(by).unwrap_or_else(|| id.to_owned());
                out.insert("by".into(), by.at("id").clone());
                out.insert("byName".into(), name.into());
            }
            return out;
        }
        let id = js::string(by);
        if let Some(name) = self.bot_name(&id) {
            named(&mut out, &id, &name);
        } else if let Some(person) = self.people().iter().find(|person| person.id == id) {
            named(&mut out, &id, &person.name);
        } else {
            named(&mut out, &id, &id);
        }
        out
    }

    /// A line of a task's history, its handoffs kept in step.
    pub fn record_history(&mut self, task: &mut Value, from: &str, to: &str, by: &Value, note: &str, at: Option<i64>) {
        let at = at.unwrap_or_else(now_ms);
        let mut entry = Map::new();
        entry.insert("at".into(), at.into());
        for (key, value) in self.actor_info(by) {
            entry.insert(key, value);
        }
        entry.insert("from".into(), from.into());
        entry.insert("to".into(), to.into());
        if !note.is_empty() {
            entry.insert("note".into(), note.into());
        }
        let history = task.list_mut("history");
        history.push(Value::Object(entry));
        if history.len() > MAX_HISTORY {
            history.drain(..history.len() - MAX_HISTORY);
        }
        self.sync_handoffs(task);
    }

    /// Keeps the rail card on the run that created this task in step with the task's status and chat.
    pub fn sync_handoffs(&mut self, task: &Value) {
        let id = id_of(task).to_owned();
        let has = |run: &bk_state::Run| run.extra.list("taskHandoffs").iter().any(|handoff| handoff.text("taskId") == Some(id.as_str()));
        self.st.change_runs(has, |run| {
            for handoff in run.extra.list_mut("taskHandoffs") {
                if handoff.text("taskId") == Some(id.as_str()) {
                    sync_handoff(task, handoff);
                }
            }
        });
    }

    // ── how tasks relate ────────────────────────────────────────────────────────────────────────

    /// The tasks a task waits on that are not finished yet. One that was deleted is waited on no more.
    pub fn waiting_on(&self, task: &Value) -> Vec<Value> {
        task.list("dependsOn")
            .iter()
            .filter_map(|id| self.all().iter().find(|other| other.at("id") == id))
            .filter(|other| !matches!(other.text("status"), Some("done" | "archived")))
            .cloned()
            .collect()
    }

    /// The tasks that are a part of this one.
    pub fn subtasks(&self, task: &Value) -> Vec<Value> {
        self.all().iter().filter(|other| other.has("parentId") && other.at("parentId") == task.at("id")).cloned().collect()
    }

    /// The nearest ancestor Epic of a task (walking `parentId` upward), or nothing.
    pub fn ancestor_epic(&self, task: &Value) -> Option<Value> {
        ancestor_epic_in(self.st, task)
    }

    /// Progress counts for all non-archived child tasks rolling up under an Epic.
    pub fn epic_progress(&self, epic: &Value) -> Value {
        epic_progress_in(self.st, epic)
    }

    pub fn review_mode(&self, task: &Value) -> &'static str {
        review_mode_of(task)
    }

    /// The bot that reviews a task: from `reviewers`, an explicit orchestrator, an ancestor Epic, or the creating bot.
    pub fn resolve_orchestrator_bot_id(&self, task: &Value) -> Option<String> {
        orchestrator_in(self.st, task)
    }

    /// All bot reviewers configured on a task, in order, without repeats.
    pub fn resolve_bot_reviewer_ids(&self, task: &Value) -> Vec<String> {
        let mut list: Vec<String> = Vec::new();
        for reviewer in self.reviewers_of_task(task) {
            if reviewer.kind == "bot" && self.is_bot(&reviewer.id) && !list.contains(&reviewer.id) {
                list.push(reviewer.id);
            }
        }
        if !list.is_empty() {
            return list;
        }
        self.resolve_orchestrator_bot_id(task).into_iter().collect()
    }

    /// Whether a bot owns, created, reviews, or orchestrates this task (directly or via an ancestor Epic).
    pub fn can_manage(&self, bot: &str, task: &Value) -> bool {
        if task.text("botId") == Some(bot)
            || task.text("createdBy") == Some(bot)
            || task.text("orchestratorBotId") == Some(bot)
            || task.text("reviewerBotId") == Some(bot)
        {
            return true;
        }
        let is_bot = |actor: &Value| actor.text("kind") == Some("bot") && actor.text("id") == Some(bot);
        if is_bot(task.at("assignee")) || is_bot(task.at("orchestrator")) || task.list("reviewers").iter().any(is_bot) {
            return true;
        }
        self.ancestor_epic(task)
            .is_some_and(|epic| epic.text("orchestratorBotId") == Some(bot) || is_bot(epic.at("orchestrator")) || epic.text("createdBy") == Some(bot))
    }

    /// Whether the chat of a task is running a turn or has a ready queued message about to drain.
    pub fn has_pending_chat_work(&self, chat: Option<&str>) -> bool {
        let Some(chat) = chat.filter(|chat| !chat.is_empty()) else { return false };
        self.ws.active.has(chat) || bk_core::queued(self.st, chat).iter().any(|item| !item.truthy("heldAfterStop"))
    }

    /// A working task whose run was stopped by the person, and whose chat is idle in the grace window.
    pub fn is_stopped_idle(&self, task: &Value) -> bool {
        is_stopped_idle_in(self.ws, task)
    }
}

/// A working task whose run was stopped by the person, and whose chat is idle in the grace window.
pub(crate) fn is_stopped_idle_in(ws: &Workspace, task: &Value) -> bool {
    task.text("status") == Some("working") && !task.at("stoppedAt").is_null() && !task.filled("chatId").is_some_and(|chat| ws.active.has(chat))
}

/// Runs `look` with what the role rules need to know about a task in `st`: its Epic and project, and which ids are bots.
pub(crate) fn with_context_in<R>(st: &State, task: &Value, look: impl FnOnce(&TaskContext) -> R) -> R {
    let epic = ancestor_epic_in(st, task);
    let project = task.filled("projectId").and_then(|id| st.doc(Docs::Projects, id)).cloned();
    let is_bot = |id: &str| is_bot(st, id);
    look(&TaskContext { epic: epic.as_ref(), project: project.as_ref(), is_bot: Some(&is_bot) })
}

/// The nearest ancestor Epic of a task in `st`.
pub fn ancestor_epic_in(st: &State, task: &Value) -> Option<Value> {
    if !task.truthy("parentId") {
        return None;
    }
    let all = tasks(st);
    let mut seen = vec![task.at("id").clone()];
    let mut at = all.iter().find(|other| other.at("id") == task.at("parentId"));
    while let Some(parent) = at {
        if seen.contains(parent.at("id")) {
            break;
        }
        seen.push(parent.at("id").clone());
        if parent.text("kind") == Some("epic") {
            return Some(parent.clone());
        }
        at = if parent.truthy("parentId") { all.iter().find(|other| other.at("id") == parent.at("parentId")) } else { None };
    }
    None
}

/// Progress counts for all non-archived child tasks rolling up under an Epic, in `st`.
pub fn epic_progress_in(st: &State, epic: &Value) -> Value {
    fn walk(all: &[Value], parent: &Value, seen: &mut Vec<Value>, counts: &mut Value) {
        for child in all {
            if !(child.has("parentId") && child.at("parentId") == parent) || seen.contains(child.at("id")) {
                continue;
            }
            seen.push(child.at("id").clone());
            if child.text("status") != Some("archived") && child.text("kind") != Some("epic") {
                bump(counts, "total");
                if let Some(status) = child.text("status").filter(|status| counts.has(status) && *status != "total") {
                    bump(counts, status);
                }
            }
            walk(all, child.at("id"), seen, counts);
        }
    }
    let mut counts = json!({"total": 0, "done": 0, "working": 0, "review": 0, "blocked": 0, "ready": 0, "later": 0});
    let mut seen = vec![epic.at("id").clone()];
    walk(tasks(st), epic.at("id"), &mut seen, &mut counts);
    counts
}

/// How a task is reviewed: "person" unless it says otherwise.
pub(crate) fn review_mode_of(task: &Value) -> &'static str {
    match task.text("review") {
        Some("creator") => "creator",
        Some("auto") => "auto",
        Some("bot") => "bot",
        _ => "person",
    }
}

/// The bot that reviews a task in `st`: from `reviewers`, an explicit orchestrator, an ancestor Epic, or the creating bot.
pub fn orchestrator_in(st: &State, task: &Value) -> Option<String> {
    if let Some(reviewers) = task.at("reviewers").as_array() {
        if let Some(found) = reviewers.iter().find(|r| r.text("kind") == Some("bot") && r.text("id").is_some_and(|id| is_bot(st, id))) {
            return found.text("id").map(str::to_owned);
        }
        if !reviewers.is_empty() {
            return None;
        }
    }
    let mode = review_mode_of(task);
    if mode == "person" || mode == "auto" {
        return None;
    }
    if let Some(id) = task.filled("orchestratorBotId").filter(|id| is_bot(st, id)) {
        return Some(id.to_owned());
    }
    let epic = ancestor_epic_in(st, task);
    if let Some(id) = epic.as_ref().and_then(|epic| epic.filled("orchestratorBotId")).filter(|id| is_bot(st, id)) {
        return Some(id.to_owned());
    }
    let created_by = task.at("createdBy");
    if mode == "creator" && created_by.as_str().is_some_and(|id| !id.is_empty() && id != "person" && is_bot(st, id)) {
        return task.text("createdBy").map(str::to_owned);
    }
    None
}

/// Whether a creator or orchestrator review of `task_id` is still waiting in `chat` (not resolved, overridden or deleted).
pub(crate) fn needs_review_in(st: &State, task_id: &str, chat: &bk_state::Chat) -> bool {
    let Some(task) = tasks(st).iter().find(|t| id_of(t) == task_id) else { return false };
    let reviewer = task.filled("reviewerBotId").map(str::to_owned).or_else(|| orchestrator_in(st, task));
    let waiting = (task.text("status") == Some("review") && task.truthy("reviewerBotId")) || (task.text("status") == Some("blocked") && reviewer.is_some());
    let Some(reviewer) = reviewer.filter(|_| waiting) else { return false };
    if chat.extra.truthy("hostDispatch") || chat.bot_id != reviewer {
        return false;
    }
    is_bot(st, &reviewer)
}

pub(crate) fn truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

fn bump(counts: &mut Value, key: &str) {
    let next = counts.whole(key).unwrap_or(0) + 1;
    counts.put(key, next);
}

/// Puts a handoff in step with its task.
pub(crate) fn sync_handoff(task: &Value, handoff: &mut Value) {
    handoff.put("status", task.at("status").clone());
    if task.truthy("chatId") {
        handoff.put("chatId", task.at("chatId").clone());
    }
    // Stopped by the person: the board keeps it Working for a grace period, then Blocked. The chat that handed it
    // off says "stopped" all along.
    if task_stopped(task) {
        handoff.put("stopped", true);
    } else {
        handoff.drop_field("stopped");
    }
    // When the task first ended, so its end divider in the chat that handed it off keeps its place.
    if matches!(task.text("status"), Some("done" | "archived" | "blocked")) || handoff.truthy("stopped") {
        if handoff.at("finished").is_null() {
            handoff.put("finished", now_ms());
        }
    } else {
        handoff.drop_field("finished");
    }
}

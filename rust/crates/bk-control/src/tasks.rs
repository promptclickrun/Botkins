//! The Task Board's calls and a project's pipeline (the tasks of `control-projects.mjs`).
//!
//! Each call finds a task, a project, a bot or a person by the name someone typed and hands the work to
//! the app's own call, which checks what it is given. A review, an update or a gate as a person is that
//! person's app call. As a bot or an outside agent it goes to the board itself ([`Terminal::task_board`]),
//! as in JavaScript.
//!
//! A task whose words invoke a script command needs the person's yes before it may run, as a routine does.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::number};
use bk_core::BoxFuture;
use bk_state::Docs;
use bk_tasks::{Tasks, pipeline_rules};
use bk_team::{
    task_factory::{self, FilterContext, StatsOptions, Timing},
    task_roles::{self, Actor, TaskContext},
};

use crate::{
    api::{Api, Req, bad, coded, text, truth, typed, when},
    lookup::{bot, name_of, pick},
    scripts::needs_script_yes,
    terminal::TaskBoard,
};

/// The lanes of the board (`LANES` of `tasks.mjs`), and the lane of what was put away.
const LANES: [&str; 6] = ["later", "ready", "working", "review", "blocked", "done"];
const LANES_AND_ARCHIVE: [&str; 7] = ["later", "ready", "working", "review", "blocked", "done", "archived"];
const PRIORITIES: [&str; 4] = ["low", "normal", "high", "urgent"];
const REVIEW_MODES: [&str; 4] = ["person", "creator", "auto", "bot"];
const KINDS: [&str; 2] = ["task", "epic"];
const NOT_CONFIGURED: &str = "External agents are not configured on this computer.";
const NO_BOARD: &str = "That's not supported on this Botkins host yet.";

/// The Rust host's Task Board, as [`Terminal::task_board`] gives it.
pub struct Board(pub Arc<Tasks>);

impl TaskBoard for Board {
    fn external_name(&self, id: &str) -> Option<String> {
        self.0.links.external.name_of(id)
    }

    fn external_actor(&self, id: &str) -> Result<Value> {
        if !self.0.links.external.enabled() {
            return Err(Error::new(NOT_CONFIGURED));
        }
        self.0.links.external.find_principal(&json!({"kind": "external", "id": id}), false)
    }

    fn review_as(&self, id: &str, decision: &str, actor: Value, note: &str) -> BoxFuture<Result<()>> {
        let (tasks, id, decision, note) = (self.0.clone(), id.to_owned(), json!(decision), json!(note));
        Box::pin(async move { tasks.review(&id, &decision, &actor, &note, None).await.map(|_| ()) })
    }

    fn interject_as(&self, id: &str, words: &str, actor: Value, kind: &str) -> BoxFuture<Result<Value>> {
        let (tasks, id, words, kind) = (self.0.clone(), id.to_owned(), json!(words), json!(kind));
        Box::pin(async move { tasks.interject(&id, &words, &actor, &kind).await })
    }

    fn decide_as(&self, id: &str, decision: &str, actor: Value, note: &str) -> BoxFuture<Result<()>> {
        let (tasks, id, decision, note) = (self.0.clone(), id.to_owned(), decision.to_owned(), json!(note));
        Box::pin(async move { tasks.decide(&id, &decision, &actor, &note, None).await.map(|_| ()) })
    }
}

fn board(req: &Req) -> Result<Arc<dyn TaskBoard>> {
    req.terminal.task_board().ok_or_else(|| coded("UNSUPPORTED", NO_BOARD))
}

fn one_of(list: &[&str], value: &Value, what: &str) -> Result<String> {
    match value.as_str().filter(|word| list.contains(word)) {
        Some(word) => Ok(word.to_owned()),
        None => Err(bad(format!("{what} is one of {}.", list.join(", ")))),
    }
}

fn title_of(task: &Value) -> String {
    js::string(task.at("title"))
}

fn named(project: &Value) -> Value {
    json!({"id": project.at("id"), "name": project.at("name")})
}

/// What the views read, copied once so the workspace is not held while they are made.
struct Look {
    tasks: Vec<Value>,
    projects: Vec<Value>,
    workflows: Vec<Value>,
    bots: Vec<(String, String)>,
    /// The people of this computer, `(id, name)`: the owner and the team's members.
    people: Vec<(String, String)>,
    board: Option<Arc<dyn TaskBoard>>,
}

impl Look {
    fn new(req: &Req) -> Self {
        let team = req.ws.team();
        let read = |item: &Value| (item.text("id").unwrap_or_default().to_owned(), item.text("name").unwrap_or_default().to_owned());
        let listed = team.list("people");
        let people = if listed.is_empty() {
            std::iter::once(("owner".to_owned(), "Owner".to_owned())).chain(team.list("members").iter().map(read)).collect()
        } else {
            listed.iter().map(read).collect()
        };
        let state = req.ws.read();
        Self {
            tasks: state.docs(Docs::Tasks).to_vec(),
            projects: state.docs(Docs::Projects).to_vec(),
            workflows: state.docs(Docs::Workflows).to_vec(),
            bots: state.bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect(),
            people,
            board: req.terminal.task_board(),
        }
    }

    fn task(&self, reference: &Value) -> Result<Value> {
        pick(&self.tasks, reference, "task", "botkins tasks list", &title_of, false, 200).cloned()
    }

    fn project(&self, reference: &Value) -> Result<Value> {
        pick(&self.projects, reference, "project", "botkins projects list", &name_of, false, 200).cloned()
    }

    fn project_by_id(&self, id: &Value) -> Option<&Value> {
        self.projects.iter().find(|project| truth(id) && project.at("id") == id)
    }

    fn task_by_id(&self, id: &Value) -> Option<&Value> {
        self.tasks.iter().find(|task| task.at("id") == id)
    }

    fn bot_name(&self, id: &str) -> Option<&str> {
        self.bots.iter().find(|(bot, _)| bot == id).map(|(_, name)| name.as_str())
    }

    fn is_bot(&self, id: &str) -> bool {
        self.bot_name(id).is_some()
    }

    fn person_name(&self, id: &str) -> String {
        if id.is_empty() || id == "person" || id == "owner" {
            return self.people.iter().find(|(person, _)| person == "owner").map_or("Owner".into(), |(_, name)| name.clone());
        }
        self.people.iter().find(|(person, _)| person == id).map_or_else(|| id.to_owned(), |(_, name)| name.clone())
    }

    fn label(&self, actor: &Actor) -> String {
        match actor.kind {
            "bot" => self.bot_name(&actor.id).map_or_else(|| actor.id.clone(), str::to_owned),
            "external" => self.board.as_ref().and_then(|board| board.external_name(&actor.id)).unwrap_or_else(|| actor.id.clone()),
            _ => self.person_name(&actor.id),
        }
    }

    fn actor_view(&self, actor: &Actor) -> Value {
        json!({"kind": actor.kind, "id": actor.id, "name": self.label(actor)})
    }

    /// `actorView` of an actor as a task keeps it.
    fn kept_actor_view(&self, actor: &Value) -> Value {
        let name = task_roles::normalize_actor(Some(actor), false, "actor").ok().flatten().map(|known| self.label(&known));
        json!({"kind": actor.at("kind"), "id": actor.at("id"), "name": name.map_or_else(|| actor.at("id").clone(), |name| json!(name))})
    }

    fn epic(&self, task: &Value) -> Option<&Value> {
        if !truth(task.at("parentId")) {
            return None;
        }
        let mut seen = vec![task.at("id")];
        let mut at = self.task_by_id(task.at("parentId"));
        while let Some(parent) = at {
            if seen.contains(&parent.at("id")) {
                break;
            }
            seen.push(parent.at("id"));
            if parent.text("kind") == Some("epic") {
                return Some(parent);
            }
            at = if truth(parent.at("parentId")) { self.task_by_id(parent.at("parentId")) } else { None };
        }
        None
    }

    /// The tasks a task waits on that are not finished. One that was deleted is waited on no more.
    fn waiting_on(&self, task: &Value) -> Vec<&Value> {
        task.list("dependsOn").iter().filter_map(|id| self.task_by_id(id)).filter(|other| !matches!(other.text("status"), Some("done" | "archived"))).collect()
    }

    fn subtasks(&self, task: &Value) -> Vec<&Value> {
        self.tasks.iter().filter(|other| other.has("parentId") && other.at("parentId") == task.at("id")).collect()
    }

    /// How far the tasks under an epic are (`epicProgress`).
    fn progress(&self, epic: &Value) -> Value {
        const COUNTED: [&str; 6] = ["done", "working", "review", "blocked", "ready", "later"];
        let mut counts = [0_u64; 7];
        let mut seen = vec![epic.at("id")];
        let mut parents = vec![epic.at("id")];
        while let Some(parent) = parents.pop() {
            for child in &self.tasks {
                if !(child.has("parentId") && child.at("parentId") == parent) || seen.contains(&child.at("id")) {
                    continue;
                }
                seen.push(child.at("id"));
                if child.text("status") != Some("archived") && child.text("kind") != Some("epic") {
                    counts[0] += 1;
                    if let Some(at) = child.text("status").and_then(|status| COUNTED.iter().position(|counted| *counted == status)) {
                        counts[at + 1] += 1;
                    }
                }
                parents.push(child.at("id"));
            }
        }
        let [total, done, working, review, blocked, ready, later] = counts;
        json!({"total": total, "done": done, "working": working, "review": review, "blocked": blocked, "ready": ready, "later": later})
    }

    fn pipeline(&self, id: &Value) -> Option<Value> {
        id.as_str().filter(|id| !id.is_empty()).and_then(|id| pipeline_rules::find_pipeline(&self.workflows, id))
    }

    fn stage(&self, task: &Value) -> Option<Value> {
        let pipeline = self.pipeline(task.at("pipelineId"))?;
        let id = task.filled("stageId")?;
        pipeline.list("stages").iter().find(|stage| stage.text("id") == Some(id)).cloned()
    }

    /// A pipeline by name or id, or null for none (`pipelineRef`).
    fn pipeline_ref(&self, reference: &Value, project: Option<&str>) -> Result<Value> {
        if reference.is_null() {
            return Ok(Value::Null);
        }
        let needle = typed(reference);
        if needle.is_empty() || needle.to_lowercase() == "none" {
            return Ok(Value::Null);
        }
        let list = pipeline_rules::pipelines_for(&self.workflows, project);
        let lower = needle.to_lowercase();
        match list.iter().find(|one| one.text("id") == Some(needle.as_str()) || one.text("name").unwrap_or_default().to_lowercase() == lower) {
            Some(found) => Ok(found.at("id").clone()),
            None => {
                let names: Vec<String> = list.iter().map(|one| js::string(one.at("name"))).collect();
                Err(coded("NOT_FOUND", format!("No pipeline is called “{needle}”. Pipelines: {}", names.join(", "))))
            }
        }
    }

    fn reviewers(&self, task: &Value, with_bots: bool) -> Vec<Actor> {
        let is_bot = |id: &str| self.is_bot(id);
        let context =
            TaskContext { epic: self.epic(task), project: self.project_by_id(task.at("projectId")), is_bot: if with_bots { Some(&is_bot) } else { None } };
        task_roles::task_reviewers(Some(task), &context)
    }

    /// A task as the command line shows it.
    fn view(&self, t: &Value) -> Value {
        let project = self.project_by_id(t.at("projectId"));
        let assignee = task_roles::task_assignee(Some(t));
        let orchestrator = task_roles::task_orchestrator(Some(t));
        let reviewers = self.reviewers(t, true);
        let tied = |other: &Value| json!({"id": other.at("id"), "title": other.at("title"), "status": other.at("status")});
        let bot_or_null = |id: &Value| id.as_str().and_then(|id| self.bot_name(id)).map_or(Value::Null, |name| json!(name));
        let nonempty = |key: &str| (!t.list(key).is_empty()).then(|| t.at(key).clone());
        let set = |key: &str| truth(t.at(key)).then(|| t.at(key).clone());

        let mut out = Map::new();
        let mut put = |key: &str, value: Option<Value>| {
            if let Some(value) = value {
                out.insert(key.to_owned(), value);
            }
        };
        put("id", Some(t.at("id").clone()));
        put("kind", Some(json!(if t.text("kind") == Some("epic") { "epic" } else { "task" })));
        put("title", t.has("title").then(|| t.at("title").clone()));
        put("details", Some(if t.at("body").is_null() { json!("") } else { t.at("body").clone() }));
        put("status", t.has("status").then(|| t.at("status").clone()));
        put("priority", t.has("priority").then(|| t.at("priority").clone()));
        put("bot", Some(bot_or_null(t.at("botId"))));
        put("botId", Some(t.at("botId").clone()));
        put("assignee", assignee.as_ref().map(|actor| self.actor_view(actor)));
        put(
            "createdBy",
            Some(if t.text("createdBy") == Some("person") {
                json!("person")
            } else {
                json!(t.text("createdBy").and_then(|id| self.bot_name(id)).unwrap_or("a bot"))
            }),
        );
        put("review", set("review"));
        put("orchestratorActor", orchestrator.as_ref().map(|actor| self.actor_view(actor)));
        put("orchestrator", orchestrator.as_ref().map(|actor| json!(self.label(actor))));
        put("orchestratorBotId", set("orchestratorBotId"));
        put("reviewers", (!reviewers.is_empty()).then(|| reviewers.iter().map(|actor| self.actor_view(actor)).collect()));
        put("reviewRule", (!reviewers.is_empty() && truth(t.at("reviewRule"))).then(|| json!(task_roles::task_review_rule(Some(t)))));
        put("reviewDecisions", t.object("reviewDecisions").filter(|decided| !decided.is_empty()).map(|_| t.at("reviewDecisions").clone()));
        put("reviewerBotId", set("reviewerBotId"));
        put("reviewer", truth(t.at("reviewerBotId")).then(|| json!(t.text("reviewerBotId").and_then(|id| self.bot_name(id)).unwrap_or("a bot"))));
        put("targetDate", set("targetDate"));
        put("progress", (t.text("kind") == Some("epic")).then(|| self.progress(t)));
        put("project", project.map(named));
        put("parent", t.has("parentId").then(|| self.task_by_id(t.at("parentId"))).flatten().map(tied));
        put("dependsOn", (!t.list("dependsOn").is_empty()).then(|| t.list("dependsOn").iter().filter_map(|id| self.task_by_id(id)).map(tied).collect()));
        let waiting: Vec<Value> = self.waiting_on(t).into_iter().map(tied).collect();
        put("waitingOn", (!waiting.is_empty()).then_some(Value::Array(waiting)));
        let parts: Vec<Value> = self.subtasks(t).into_iter().map(tied).collect();
        put("subtasks", (!parts.is_empty()).then_some(Value::Array(parts)));
        put("problem", set("problem"));
        put("attachments", nonempty("attachments"));
        put("result", set("result"));
        put("chatId", set("chatId"));
        put("orchestrationChatId", set("orchestrationChatId"));
        put("reviewChatId", set("reviewChatId"));
        put("updates", nonempty("updates"));
        put("seenUpdateId", set("seenUpdateId"));
        put("history", nonempty("history"));
        put(
            "pipeline",
            truth(t.at("pipelineId"))
                .then(|| json!({"id": t.at("pipelineId"), "name": self.pipeline(t.at("pipelineId")).map_or(Value::Null, |found| found.at("name").clone())})),
        );
        put("stage", self.stage(t).map(|stage| json!({"id": t.at("stageId"), "name": stage.at("name")})));
        put(
            "gate",
            truth(t.at("gate")).then(|| {
                let gate = t.at("gate");
                let mut held = Map::new();
                held.insert("kind".into(), gate.at("kind").clone());
                if truth(gate.at("reason")) {
                    held.insert("reason".into(), gate.at("reason").clone());
                }
                held.insert("waitingOn".into(), gate.list("waitingOn").iter().map(|actor| self.kept_actor_view(actor)).collect());
                Value::Object(held)
            }),
        );
        put(
            "stageHistory",
            (!t.list("stageHistory").is_empty()).then(|| {
                t.list("stageHistory")
                    .iter()
                    .map(|visit| {
                        let mut shown = visit.clone();
                        if shown.is_object() {
                            shown.put("enteredAt", when(visit.at("enteredAt")));
                            if truth(visit.at("exitedAt")) {
                                shown.put("exitedAt", when(visit.at("exitedAt")));
                            }
                        }
                        shown
                    })
                    .collect()
            }),
        );
        put("branch", set("branch"));
        put("threadChatId", set("threadChatId"));
        put("prUrl", set("prUrl"));
        put("mergeCommit", set("mergeCommit"));
        put("mergedSha", set("mergedSha"));
        put("verifier", truth(t.at("verifier")).then(|| self.kept_actor_view(t.at("verifier"))));
        put("shipBypassRules", t.at("shipBypassRules").is_boolean().then(|| t.at("shipBypassRules").clone()));
        put("createdAt", Some(when(t.at("createdAt"))));
        put("updatedAt", Some(when(t.at("updatedAt"))));
        Value::Object(out)
    }

    /// Who a caller means: null for none, else `{ kind, id }` (`resolveActor`).
    fn actor(&self, req: &Req, reference: &Value, what: &str) -> Result<Value> {
        if reference.is_null() || reference == &json!("") {
            return Ok(Value::Null);
        }
        let given = reference.as_str();
        if reference.text("kind") == Some("external") || given.is_some_and(|given| given.starts_with("external:")) {
            if !["assignee", "reviewer", "actor"].contains(&what) {
                return Err(bad("External agents cannot orchestrate or verify a pipeline."));
            }
            let id = match given {
                Some(given) => json!(&given["external:".len()..]),
                None => reference.at("id").clone(),
            };
            let id = text(&id, 200, "an external agent ID")?;
            task_roles::normalize_actor(Some(&json!({"kind": "external", "id": id})), true, what)?;
            return match &self.board {
                Some(board) => board.external_actor(&id),
                None => Err(Error::new(NOT_CONFIGURED)),
            };
        }
        if reference.is_object() {
            return match reference.text("kind") {
                Some("bot") => Ok(json!({"kind": "bot", "id": bot(&req.ws, reference.at("id"))?.at("id")})),
                Some("person") => self.person(&typed(reference.at("id"))),
                _ => Err(bad(format!("Invalid {what}."))),
            };
        }
        let raw = typed(reference);
        if raw.is_empty() {
            return Ok(Value::Null);
        }
        let lower = raw.to_lowercase();
        if lower == "owner" || lower == "person" {
            return Ok(json!({"kind": "person", "id": "owner"}));
        }
        if lower.starts_with("bot:") {
            return Ok(json!({"kind": "bot", "id": bot(&req.ws, &json!(js::slice(&raw, 4, usize::MAX)))?.at("id")}));
        }
        if lower.starts_with("person:") {
            return self.person(js::trim(js::slice(&raw, 7, usize::MAX)));
        }
        if let Some((id, _)) = self.bots.iter().find(|(id, name)| *id == raw || name.to_lowercase() == lower) {
            return Ok(json!({"kind": "bot", "id": id}));
        }
        if let Some((id, _)) = self.people.iter().find(|(id, name)| *id == raw || name.to_lowercase() == lower) {
            return Ok(json!({"kind": "person", "id": id}));
        }
        // Neither a whole name: the bot lookup, which takes the start of a name and says what it can't find.
        Ok(json!({"kind": "bot", "id": bot(&req.ws, &json!(raw))?.at("id")}))
    }

    fn person(&self, raw: &str) -> Result<Value> {
        let lower = raw.to_lowercase();
        if raw.is_empty() || lower == "owner" || lower == "person" {
            return Ok(json!({"kind": "person", "id": "owner"}));
        }
        match self.people.iter().find(|(id, name)| id == raw || name.to_lowercase() == lower) {
            Some((id, _)) => Ok(json!({"kind": "person", "id": id})),
            None => Err(coded("NOT_FOUND", format!("Unknown person {raw}."))),
        }
    }

    /// The actor of `--as`, or the owner when there is none.
    fn acting(&self, req: &Req, options: &Value, what: &str) -> Result<Value> {
        if !truth(options.at("as")) {
            return Ok(json!({"kind": "person", "id": "owner"}));
        }
        let actor = self.actor(req, options.at("as"), what)?;
        if actor.is_null() {
            return Err(bad("Name who it is."));
        }
        Ok(actor)
    }

    /// Several actors: a list, or one; the ones that are nobody are left out.
    fn actors(&self, req: &Req, given: &Value, what: &str) -> Result<Vec<Value>> {
        let list = given.as_array().cloned().unwrap_or_else(|| vec![given.clone()]);
        let mut out = Vec::new();
        for one in &list {
            let actor = self.actor(req, one, what)?;
            if !actor.is_null() {
                out.push(actor);
            }
        }
        Ok(out)
    }

    /// What ties a task, from what a caller gave: `project` and `parent` by name or id (null for none), `after` as the
    /// tasks to wait on (an empty list for none).
    fn ties(&self, data: &Value, into: &mut Map) -> Result<()> {
        let after = data.at("after");
        if !after.is_null() && !after.is_array() {
            return Err(bad("Give the tasks to wait on as a list."));
        }
        if data.has("project") {
            let id = if data.at("project").is_null() { Value::Null } else { self.project(data.at("project"))?.at("id").clone() };
            into.insert("projectId".into(), id);
        }
        if data.has("parent") {
            let id = if data.at("parent").is_null() { Value::Null } else { self.task(data.at("parent"))?.at("id").clone() };
            into.insert("parentId".into(), id);
        }
        if data.has("after") {
            let mut ids = Vec::new();
            for reference in after.as_array().into_iter().flatten() {
                ids.push(self.task(reference)?.at("id").clone());
            }
            into.insert("dependsOn".into(), Value::Array(ids));
        }
        Ok(())
    }
}

/// The bot an actor is, for the legacy `botId` of a task.
fn bot_of(actor: &Value) -> Value {
    if actor.text("kind") == Some("bot") { actor.at("id").clone() } else { Value::Null }
}

/// The task as it is now.
fn shown(req: &Req, id: &Value) -> Result<Value> {
    let look = Look::new(req);
    Ok(look.view(&look.task(id)?))
}

/// The task a call names: what the views read, and the task.
fn found(req: &Req) -> Result<(Look, Value)> {
    let look = Look::new(req);
    let task = look.task(req.arg(0))?;
    Ok((look, task))
}

fn ship_bypass(value: &Value) -> Result<Value> {
    match value {
        Value::Null => Ok(Value::Null),
        Value::Bool(flag) => Ok(json!(flag)),
        Value::String(word) if word == "inherit" => Ok(Value::Null),
        Value::String(word) if word == "on" => Ok(json!(true)),
        Value::String(word) if word == "off" => Ok(json!(false)),
        _ => Err(bad("Use inherit, on or off for shipBypassRules.")),
    }
}

/// What a task says it does, for the question about a script command: its details, else its title.
fn words_of(details: &Value, title: &Value) -> Value {
    match details.as_str().map(js::trim).filter(|details| !details.is_empty()) {
        Some(details) => json!(details),
        None => title.clone(),
    }
}

fn script_yes(req: &Req, words: &Value, mark: &Value) -> Result<()> {
    needs_script_yes(&*req.terminal.scripts(), words, mark, "This task")
}

pub fn add(api: &mut Api) {
    reading(api);
    filters(api);
    writing(api);
    deciding(api);
}

fn reading(api: &mut Api) {
    // The board, newest first. `{ status?, bot?, assignee?, kind?, project?, parent? }` keep some of it.
    api.now("tasks.list", |req| {
        let look = Look::new(req);
        let options = req.options(0);
        let only = if truth(options.at("bot")) { Some(bot(&req.ws, options.at("bot"))?.at("id").clone()) } else { None };
        let assignee = if truth(options.at("assignee")) { look.actor(req, options.at("assignee"), "assignee")? } else { Value::Null };
        let lane = if options.has("status") { Some(one_of(&LANES_AND_ARCHIVE, options.at("status"), "A status")?) } else { None };
        let kind = if options.has("kind") { Some(one_of(&KINDS, options.at("kind"), "A kind")?) } else { None };
        let project = if options.has("project") { Some(look.project(options.at("project"))?.at("id").clone()) } else { None };
        let parent = if options.has("parent") { Some(look.task(options.at("parent"))?.at("id").clone()) } else { None };
        let kept = |entry: &&Value| {
            if only.as_ref().is_some_and(|only| entry.at("botId") != only) {
                return false;
            }
            if !assignee.is_null()
                && !task_roles::task_assignee(Some(entry))
                    .is_some_and(|current| assignee.text("kind") == Some(current.kind) && assignee.text("id") == Some(&current.id))
            {
                return false;
            }
            lane.as_deref().is_none_or(|lane| entry.text("status") == Some(lane))
                && kind.as_deref().is_none_or(|kind| entry.text("kind").unwrap_or("task") == kind)
                && project.as_ref().is_none_or(|project| entry.at("projectId") == project)
                && parent.as_ref().is_none_or(|parent| entry.at("parentId") == parent)
        };
        Ok(look.tasks.iter().filter(kept).map(|entry| look.view(entry)).collect())
    });
    // What waits for a person: the owner, or `{ person }`.
    api.now("tasks.inbox", |req| {
        let look = Look::new(req);
        let options = req.options(0);
        let person = if truth(options.at("person")) { look.actor(req, options.at("person"), "person")? } else { json!({"kind": "person", "id": "owner"}) };
        let Some(id) = person.text("id").filter(|_| person.text("kind") == Some("person")) else {
            return Err(bad("Give a person id or name for --person."));
        };
        let project = if options.has("project") { Some(look.project(options.at("project"))?.at("id").clone()) } else { None };
        let is_bot = |id: &str| look.is_bot(id);
        let kept = |entry: &&Value| {
            if project.as_ref().is_some_and(|project| entry.at("projectId") != project) {
                return false;
            }
            let context = TaskContext { epic: look.epic(entry), project: look.project_by_id(entry.at("projectId")), is_bot: Some(&is_bot) };
            task_roles::task_needs_specific_person(Some(entry), id, &context)
        };
        Ok(look.tasks.iter().filter(kept).map(|entry| look.view(entry)).collect())
    });
    api.now("tasks.stats", stats);
    api.now("tasks.get", |req| {
        let (look, task) = found(req)?;
        Ok(look.view(&task))
    });
    api.add("tasks.notes", |req| async move {
        let (_, task) = found(&req)?;
        req.handler("taskNotes", vec![task.at("id").clone()]).await
    });
}

/// Throughput, cycle time per stage, lead time and stuck tasks: `{ project?, pipeline?, stuckHours? }`.
fn stats(req: &Req) -> Result<Value> {
    let look = Look::new(req);
    let options = req.options(0);
    let project = if options.has("project") { Some(look.project(options.at("project"))?) } else { None };
    let pipeline = if options.has("pipeline") {
        let id = look.pipeline_ref(options.at("pipeline"), project.as_ref().and_then(|project| project.text("id")))?;
        look.pipeline(&id)
    } else {
        None
    };
    let hours = options.has("stuckHours").then(|| js::to_number(options.at("stuckHours")));
    if hours.is_some_and(|hours| !hours.is_finite() || hours <= 0.0 || hours > 24.0 * 90.0) {
        return Err(bad("--stuck-hours is a number of hours from 1 to 2160."));
    }
    let list: Vec<Value> = look
        .tasks
        .iter()
        .filter(|task| project.as_ref().is_none_or(|project| task.at("projectId") == project.at("id")))
        .filter(|task| pipeline.as_ref().is_none_or(|pipeline| task.at("pipelineId") == pipeline.at("id")))
        .cloned()
        .collect();
    let mut timing = Timing::default();
    if let Some(hours) = hours {
        timing.stuck_ms = hours * 3_600_000.0;
    }
    let stage_order = pipeline.as_ref().map_or(&[][..], |pipeline| pipeline.list("stages"));
    let stats = task_factory::factory_stats(&list, &StatsOptions { timing, stage_order, ..StatsOptions::default() });
    let tenth = |value: &Value, unit: f64| number(js::round(js::to_number(value) / unit) / 10.0);

    let mut out = Map::new();
    if let Some(project) = &project {
        out.insert("project".into(), named(project));
    }
    if let Some(pipeline) = &pipeline {
        out.insert("pipeline".into(), json!({"id": pipeline.at("id"), "name": pipeline.at("name")}));
    }
    out.insert("open".into(), stats.at("open").clone());
    let mut throughput = stats.at("throughput").clone();
    throughput.put("days", number(js::round(js::to_number(throughput.at("windowMs")) / 86_400_000.0)));
    out.insert("throughput".into(), throughput);
    let lead = stats.at("leadMedianMs");
    out.insert("leadMedianHours".into(), if lead.is_null() { Value::Null } else { tenth(lead, 360_000.0) });
    let stages = stats.list("stages").iter().map(|stage| {
        let mut stage = stage.clone();
        let (median, average) = (tenth(stage.at("medianMs"), 360_000.0), tenth(stage.at("averageMs"), 360_000.0));
        stage.put("medianHours", median);
        stage.put("averageHours", average);
        stage
    });
    out.insert("stages".into(), stages.collect());
    let stuck = stats.list("stuck").iter().map(|entry| {
        let task = entry.at("task");
        let mut shown = json!({"id": task.at("id"), "title": task.at("title"), "reason": entry.at("reason"), "hours": tenth(entry.at("forMs"), 360_000.0)});
        if truth(entry.at("stageName")) {
            shown.put("stage", entry.at("stageName").clone());
        }
        shown
    });
    out.insert("stuck".into(), stuck.collect());
    Ok(Value::Object(out))
}

/// The owner's saved task filters.
fn saved_filters(req: &Req) -> Vec<Value> {
    let settings = req.ws.read().key("settings").clone();
    task_factory::clean_saved_filters(settings.get("taskFilters"))
}

fn all_filters(req: &Req) -> Vec<Value> {
    task_factory::builtin_task_filters().as_array().cloned().unwrap_or_default().into_iter().chain(saved_filters(req)).collect()
}

fn filter(list: &[Value], reference: &Value) -> Result<Value> {
    pick(list, reference, "saved filter", "botkins tasks filters", &name_of, false, 200).cloned()
}

/// One of the owner's own filters; a built-in one can't be changed.
fn own_filter(req: &Req) -> Result<Value> {
    let found = filter(&saved_filters(req), req.arg(0))?;
    if truth(found.at("builtin")) {
        return Err(bad(format!("{} is built in.", js::string(found.at("name")))));
    }
    Ok(found)
}

/// A number in base 36, as `toString(36)` writes it.
fn base36(mut value: u64) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((value % 36) as u32, 36).unwrap_or('0'));
        value /= 36;
        if value == 0 {
            break;
        }
    }
    digits.iter().rev().collect()
}

fn filters(api: &mut Api) {
    api.now("tasks.filters", |req| {
        Ok(all_filters(req)
            .into_iter()
            .map(|mut entry| {
                let builtin = truth(entry.at("builtin"));
                entry.put("builtin", builtin);
                entry
            })
            .collect())
    });
    api.now("tasks.filterApply", |req| {
        let found = filter(&all_filters(req), req.arg(0))?;
        let look = Look::new(req);
        let reviewers = |task: &Value| look.reviewers(task, false);
        let context = FilterContext { me: "owner", timing: Timing::default(), reviewers_of: Some(&reviewers) };
        Ok(look.tasks.iter().filter(|task| task_factory::matches_task_filter(Some(task), found.at("filter"), &context)).map(|task| look.view(task)).collect())
    });
    api.add("tasks.filterSave", |req| async move {
        let data = req.options(0).clone();
        let name = text(data.at("name"), task_factory::MAX_FILTER_NAME, "the filter's name")?;
        let mut raw = data.at("filter").as_object().cloned().unwrap_or_default();
        let look = Look::new(&req);
        if let Some(wanted) = raw.get("project").cloned() {
            let id = if wanted == json!("none") { json!(task_factory::NO_LANE) } else { look.project(&wanted)?.at("id").clone() };
            raw.insert("project".into(), id);
        }
        if let Some(wanted) = raw.get("epic").cloned() {
            let id = if wanted == json!("none") { json!(task_factory::NO_LANE) } else { look.task(&wanted)?.at("id").clone() };
            raw.insert("epic".into(), id);
        }
        for key in ["assignee", "reviewer"] {
            let Some(wanted) = raw.get(key).cloned() else { continue };
            let word = typed(&wanted).to_lowercase();
            let who = if word == "me" || word == "none" {
                word
            } else {
                let actor = look.actor(&req, &wanted, "actor")?;
                if actor.is_null() {
                    return Err(bad("Name a bot or a person, me, or none."));
                }
                format!("{}:{}", js::string(actor.at("kind")), js::string(actor.at("id")))
            };
            raw.insert(key.into(), json!(who));
        }
        let cleaned = task_factory::clean_task_filter(Some(&Value::Object(raw)));
        if cleaned.as_object().is_none_or(Map::is_empty) {
            return Err(bad("Give the filter at least one condition."));
        }
        let saved = saved_filters(&req);
        let lower = name.to_lowercase();
        let same = saved.iter().find(|entry| entry.text("name").unwrap_or_default().to_lowercase() == lower).map(|entry| entry.at("id").clone());
        let id = same.clone().unwrap_or_else(|| {
            let random = u64::from(u32::from_le_bytes(bk_base::random_bytes::<4>())) % 1_000_000;
            json!(format!("tf_{}{}", base36(bk_base::now_ms().unsigned_abs()), base36(random)))
        });
        let entry = json!({"id": id, "name": name, "filter": cleaned});
        if same.is_none() && saved.len() >= task_factory::MAX_SAVED_FILTERS {
            return Err(bad(format!("You can keep at most {} saved filters.", task_factory::MAX_SAVED_FILTERS)));
        }
        let next: Vec<Value> = match &same {
            Some(same) => saved.into_iter().map(|held| if held.at("id") == same { entry.clone() } else { held }).collect(),
            None => saved.into_iter().chain([entry.clone()]).collect(),
        };
        req.handler("setPreferences", vec![json!({"taskFilters": next})]).await?;
        Ok(entry)
    });
    api.add("tasks.filterRename", |req| async move {
        let mut found = own_filter(&req)?;
        let label = text(req.arg(1), task_factory::MAX_FILTER_NAME, "the new name")?;
        found.put("name", label);
        let next: Vec<Value> = saved_filters(&req).into_iter().map(|held| if held.at("id") == found.at("id") { found.clone() } else { held }).collect();
        req.handler("setPreferences", vec![json!({"taskFilters": next})]).await?;
        Ok(found)
    });
    api.add("tasks.filterRemove", |req| async move {
        let found = own_filter(&req)?;
        let next: Vec<Value> = saved_filters(&req).into_iter().filter(|held| held.at("id") != found.at("id")).collect();
        req.handler("setPreferences", vec![json!({"taskFilters": next})]).await?;
        Ok(found)
    });
}

fn writing(api: &mut Api) {
    api.add("tasks.add", |req| async move {
        let data = req.options(0).clone();
        if !data.is_object() {
            return Err(bad("Give the task a title."));
        }
        script_yes(&req, &words_of(data.at("details"), data.at("title")), req.arg(1))?;
        let look = Look::new(&req);
        let assignee = if data.has("assignee") {
            look.actor(&req, data.at("assignee"), "assignee")?
        } else if truth(data.at("bot")) {
            json!({"kind": "bot", "id": bot(&req.ws, data.at("bot"))?.at("id")})
        } else {
            Value::Null
        };
        let wanted = if data.has("orchestrator") {
            Some(data.at("orchestrator"))
        } else if !data.has("reviewers") && data.has("reviewer") {
            Some(data.at("reviewer"))
        } else {
            None
        };
        let orchestrator = match wanted {
            Some(wanted) => Some(look.actor(&req, wanted, "orchestrator")?),
            None => None,
        };
        let reviewers = if data.has("reviewers") { Some(look.actors(&req, data.at("reviewers"), "reviewer")?) } else { None };

        let mut task = Map::new();
        if data.has("title") {
            task.insert("title".into(), data.at("title").clone());
        }
        if data.has("kind") {
            task.insert("kind".into(), json!(one_of(&KINDS, data.at("kind"), "A kind")?));
        }
        if data.has("details") {
            task.insert("body".into(), data.at("details").clone());
        }
        task.insert("botId".into(), bot_of(&assignee));
        if !assignee.is_null() {
            task.insert("assignee".into(), assignee);
        }
        if let Some(orchestrator) = orchestrator {
            task.insert("orchestrator".into(), orchestrator);
        }
        if let Some(reviewers) = reviewers {
            task.insert("reviewers".into(), Value::Array(reviewers));
        }
        if data.has("reviewRule") {
            task.insert("reviewRule".into(), json!(one_of(&task_roles::REVIEW_RULES, data.at("reviewRule"), "A review rule")?));
        }
        if data.has("targetDate") {
            task.insert("targetDate".into(), data.at("targetDate").clone());
        }
        if data.has("review") {
            task.insert("review".into(), json!(one_of(&REVIEW_MODES, data.at("review"), "A review mode")?));
        }
        if data.has("priority") {
            task.insert("priority".into(), json!(one_of(&PRIORITIES, data.at("priority"), "A priority")?));
        }
        if data.has("status") {
            task.insert("status".into(), json!(one_of(&LANES, data.at("status"), "A status")?));
        }
        if data.has("attachments") {
            task.insert("attachments".into(), data.at("attachments").clone());
        }
        if data.has("pipeline") {
            task.insert("pipelineId".into(), look.pipeline_ref(data.at("pipeline"), None)?);
        }
        if data.has("verifier") {
            task.insert("verifier".into(), look.actor(&req, data.at("verifier"), "verifier")?);
        }
        if data.has("shipBypassRules") {
            task.insert("shipBypassRules".into(), ship_bypass(data.at("shipBypassRules"))?);
        }
        look.ties(&data, &mut task)?;
        let id = req.handler("saveTask", vec![Value::Object(task)]).await?;
        shown(&req, &id)
    });
    api.add("tasks.edit", |req| async move {
        let (look, found) = found(&req)?;
        let patch = req.options(1).clone();
        if !patch.is_object() {
            return Err(bad("Give what to change."));
        }
        const CHANGES: [&str; 16] = [
            "title",
            "kind",
            "details",
            "bot",
            "assignee",
            "orchestrator",
            "reviewer",
            "reviewers",
            "reviewRule",
            "review",
            "targetDate",
            "priority",
            "project",
            "parent",
            "after",
            "attachments",
        ];
        if !CHANGES.iter().any(|key| patch.has(key)) && !patch.has("shipBypassRules") {
            return Err(bad("Give what to change."));
        }
        let title = if patch.at("title").is_null() { found.at("title") } else { patch.at("title") };
        let body = if patch.at("details").is_null() { found.at("body") } else { patch.at("details") };
        script_yes(&req, &words_of(body, title), req.arg(2))?;
        let assignee = if patch.has("assignee") {
            Some(look.actor(&req, patch.at("assignee"), "assignee")?)
        } else if patch.has("bot") {
            Some(if patch.at("bot").is_null() { Value::Null } else { json!({"kind": "bot", "id": bot(&req.ws, patch.at("bot"))?.at("id")}) })
        } else {
            None
        };
        let orchestrated = patch.has("orchestrator") || (patch.has("reviewer") && !patch.has("reviewers"));
        let orchestrator = if orchestrated {
            let wanted = if patch.has("orchestrator") { patch.at("orchestrator") } else { patch.at("reviewer") };
            Some(look.actor(&req, wanted, "orchestrator")?)
        } else {
            None
        };
        let reviewers = if !patch.has("reviewers") {
            None
        } else if patch.at("reviewers").is_null() {
            Some(Vec::new())
        } else {
            Some(look.actors(&req, patch.at("reviewers"), "reviewer")?)
        };

        let mut task = Map::new();
        task.insert("id".into(), found.at("id").clone());
        let kind = if patch.has("kind") {
            json!(one_of(&KINDS, patch.at("kind"), "A kind")?)
        } else if found.at("kind").is_null() {
            json!("task")
        } else {
            found.at("kind").clone()
        };
        task.insert("kind".into(), kind);
        task.insert("title".into(), title.clone());
        if !body.is_null() || found.has("body") || patch.has("details") {
            task.insert("body".into(), body.clone());
        }
        match assignee {
            Some(assignee) => {
                let bot = bot_of(&assignee);
                task.insert("assignee".into(), assignee);
                task.insert("botId".into(), bot);
            }
            None if truth(found.at("assignee")) => {
                task.insert("assignee".into(), found.at("assignee").clone());
            }
            None => {
                if found.has("botId") {
                    task.insert("botId".into(), found.at("botId").clone());
                }
            }
        }
        if let Some(orchestrator) = orchestrator {
            task.insert("orchestrator".into(), orchestrator);
        }
        if let Some(reviewers) = reviewers {
            task.insert("reviewers".into(), Value::Array(reviewers));
        }
        if patch.has("reviewRule") {
            task.insert("reviewRule".into(), json!(one_of(&task_roles::REVIEW_RULES, patch.at("reviewRule"), "A review rule")?));
        }
        if patch.has("targetDate") {
            task.insert("targetDate".into(), patch.at("targetDate").clone());
        }
        if patch.has("review") {
            task.insert("review".into(), json!(one_of(&REVIEW_MODES, patch.at("review"), "A review mode")?));
        }
        if patch.has("priority") {
            task.insert("priority".into(), json!(one_of(&PRIORITIES, patch.at("priority"), "A priority")?));
        } else if found.has("priority") {
            task.insert("priority".into(), found.at("priority").clone());
        }
        if patch.has("attachments") {
            task.insert("attachments".into(), patch.at("attachments").clone());
        }
        if patch.has("shipBypassRules") {
            task.insert("shipBypassRules".into(), ship_bypass(patch.at("shipBypassRules"))?);
        }
        look.ties(&patch, &mut task)?;
        req.handler("saveTask", vec![Value::Object(task)]).await?;
        shown(&req, found.at("id"))
    });
    api.add("tasks.move", |req| async move {
        let (_, found) = found(&req)?;
        let noted = req.arg(2).is_object() && req.arg(2).has("note");
        let options = if noted { json!({"note": req.arg(2).at("note")}) } else { json!({}) };
        let mark = if noted && !req.arg(3).is_null() { req.arg(3) } else { req.arg(2) };
        if req.arg(1) == &json!("ready") {
            script_yes(&req, &words_of(found.at("body"), found.at("title")), mark)?;
        }
        let lane = one_of(&LANES_AND_ARCHIVE, req.arg(1), "A status")?;
        req.handler("moveTask", vec![found.at("id").clone(), json!(lane), options]).await?;
        shown(&req, found.at("id"))
    });
    // Starts the task now, in its own chat: a turn of its bot's model. A task that is working already is left as it is.
    api.add("tasks.start", |req| async move {
        let (_, found) = found(&req)?;
        let already = found.text("status") == Some("working");
        if !already {
            script_yes(&req, &words_of(found.at("body"), found.at("title")), req.arg(1))?;
        }
        req.handler("startTask", vec![found.at("id").clone()]).await?;
        let mut task = shown(&req, found.at("id"))?;
        if already {
            task.put("already", true);
        }
        Ok(task)
    });
    api.add("tasks.remove", |req| async move {
        let (_, found) = found(&req)?;
        req.handler("deleteTask", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "title": found.at("title")}))
    });
}

fn note_of(options: &Value) -> String {
    options.text("note").unwrap_or_default().to_owned()
}

fn deciding(api: &mut Api) {
    api.add("tasks.review", |req| async move {
        let (look, found) = found(&req)?;
        let decision = one_of(&["approved", "changes_requested"], req.arg(1), "A review decision")?;
        let options = req.options(2).clone();
        let actor = look.acting(&req, &options, "reviewer")?;
        let id = js::string(found.at("id"));
        if actor.text("kind") == Some("person") {
            let person = js::string(actor.at("id"));
            req.handler_as(&person, "reviewTask", vec![found.at("id").clone(), json!(decision), json!(note_of(&options))]).await?;
        } else {
            board(&req)?.review_as(&id, &decision, actor, &note_of(&options)).await?;
        }
        shown(&req, found.at("id"))
    });
    // Puts a live update or a correction into a task.
    api.add("tasks.interject", |req| async move {
        let (look, found) = found(&req)?;
        let words = text(req.arg(1), 4000, "the update")?;
        let options = req.options(2).clone();
        let kind = if options.has("kind") { one_of(&["update", "correction"], options.at("kind"), "A kind")? } else { "update".to_owned() };
        let actor = look.acting(&req, &options, "actor")?;
        let done = if actor.text("kind") == Some("person") {
            let person = js::string(actor.at("id"));
            req.handler_as(&person, "interjectTask", vec![found.at("id").clone(), json!(words), json!({"kind": kind})]).await?
        } else {
            board(&req)?.interject_as(&js::string(found.at("id")), &words, actor, &kind).await?
        };
        let mut task = shown(&req, found.at("id"))?;
        for key in ["update", "delivery"] {
            if done.has(key) {
                task.put(key, done.at(key).clone());
            }
        }
        if truth(done.at("deliveryNote")) {
            task.put("deliveryNote", done.at("deliveryNote").clone());
        }
        Ok(task)
    });
    // Moves a task in a pipeline to one of its stages (its name or id, or "done").
    api.add("tasks.stage", |req| async move {
        let (look, found) = found(&req)?;
        let Some(pipeline) = look.pipeline(found.at("pipelineId")) else {
            let title = if found.at("title").is_null() { String::new() } else { js::string(found.at("title")) };
            return Err(bad(format!("{} isn't in a pipeline. Give it one with `botkins tasks pipeline`.", js::head(&title, 160))));
        };
        let wanted = typed(req.arg(1)).to_lowercase();
        let stages = pipeline.list("stages");
        let target = if wanted == "done" {
            Some(json!("done"))
        } else {
            stages
                .iter()
                .find(|stage| stage.text("id") == Some(&wanted) || stage.text("name").unwrap_or_default().to_lowercase() == wanted)
                .map(|stage| stage.at("id").clone())
        };
        let Some(target) = target else {
            let names: Vec<String> = stages.iter().map(|stage| js::string(stage.at("name"))).collect();
            return Err(bad(format!("Its pipeline's stages are {} and done.", names.join(", "))));
        };
        req.handler("moveTaskStage", vec![found.at("id").clone(), target, json!(note_of(req.options(2)))]).await?;
        shown(&req, found.at("id"))
    });
    // Decides a task's open gate: approve, send_back (with a note), or ship.
    api.add("tasks.gate", |req| async move {
        let (look, found) = found(&req)?;
        let decision = one_of(&["approve", "send_back", "ship"], req.arg(1), "A gate decision")?;
        let options = req.options(2).clone();
        let actor = look.acting(&req, &options, "person")?;
        if actor.text("kind") == Some("person") {
            let person = js::string(actor.at("id"));
            req.handler_as(&person, "taskStageGate", vec![found.at("id").clone(), json!(decision), json!(note_of(&options))]).await?;
        } else {
            board(&req)?.decide_as(&js::string(found.at("id")), &decision, actor, &note_of(&options)).await?;
        }
        shown(&req, found.at("id"))
    });
    // Puts a task (or an epic's new child tasks) into a pipeline, or takes it out with null or "none".
    api.add("tasks.pipeline", |req| async move {
        let (look, found) = found(&req)?;
        let pipeline = look.pipeline_ref(req.arg(1), None)?;
        req.handler("setTaskPipeline", vec![found.at("id").clone(), pipeline]).await?;
        shown(&req, found.at("id"))
    });
    // A project's default pipeline: shown, set, or (with "none") cleared.
    api.add("projects.pipeline", |req| async move {
        let look = Look::new(&req);
        let found = look.project(req.arg(0))?;
        if req.has(1) {
            let pipeline = look.pipeline_ref(req.arg(1), found.text("id"))?;
            req.handler("setProjectPipeline", vec![found.at("id").clone(), pipeline]).await?;
        }
        let look = Look::new(&req);
        let held = look.project(found.at("id"))?;
        let pipeline = look.pipeline(held.at("defaultPipelineId")).map_or(Value::Null, |one| {
            let stages: Value = one.list("stages").iter().map(|stage| stage.at("name").clone()).collect();
            json!({"id": one.at("id"), "name": one.at("name"), "stages": stages})
        });
        Ok(json!({"project": named(&found), "pipeline": pipeline}))
    });
}

//! The Task Board's tools for bots (`task_create`, `task_list`, `task_interject`, `task_update`): what a bot may do, what each
//! one answers, and the references a bot writes by name.
//!
//! Follows `tools` at the end of desktop/desktop/tasks.mjs. `task_create` and `task_update` are in `tool_create.rs` and `tool_update.rs`.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, rules};
use bk_state::{Bot, Docs, Run};
use bk_team::task_roles::{Actor, REVIEW_RULES, normalize_actor, task_assignee, task_orchestrator};

use crate::{
    Tasks,
    cx::{Cx, truthy},
    text::{KINDS, MAX_DEPENDS, PER_TURN, PRIORITIES, REVIEW_MODES},
    util::{id_of, shown_text},
};

/// The bot, chat and run a tool call is made in.
pub(crate) struct Scene {
    pub bot: Bot,
    pub chat: String,
    pub run: Run,
    pub turn: Arc<Turn>,
}

impl Scene {
    /// Checks that the call may be made now (the wrapper of every tool in the JavaScript `tool` helper).
    fn open(ws: &Arc<Workspace>, turn: &Arc<Turn>, name: &str) -> Result<Self> {
        let (run, bot) = {
            let state = ws.read();
            (turn.run(&state, Run::clone), state.bot(&turn.speaking()).or_else(|| state.bot(&turn.bot_id)).cloned())
        };
        if name != "task_list" && (turn.sender.agent().is_some() || run.as_ref().is_some_and(|run| acts_for_agent(&run.extra))) {
            return Err(Error::new("External agents can only list tasks."));
        }
        let (Some(run), Some(bot)) = (run, bot) else { return Err(Error::new("This turn is no longer active")) };
        if turn.state().stopped || ws.is_closing() || !turn_live(ws, turn) {
            return Err(Error::new("This turn is no longer active"));
        }
        Ok(Self { bot, chat: turn.chat_id.clone(), run, turn: turn.clone() })
    }

    /// Whether the call may still act (`stillActive`).
    pub fn still_active(&self, ws: &Arc<Workspace>) -> Result<()> {
        // Let go of at once: a helper's turn is asked for the same below.
        let over = {
            let state = self.turn.state();
            state.stopped || state.ended
        };
        if over || ws.is_closing() || !turn_live(ws, &self.turn) {
            return Err(Error::new("This turn has ended."));
        }
        Ok(())
    }
}

/// Whether a run is for an outside agent (`agentOriginOf`).
fn acts_for_agent(run: &Map) -> bool {
    bk_core::people::agent_origin(run).is_some()
}

/// Whether a tool call made for this turn may still act: the chat's running turn, or a helper still working for the chat (`turnLive`).
fn turn_live(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    if ws.active.get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(&held, turn)) {
        return true;
    }
    let state = turn.state();
    turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)) && !state.stopped && !state.ended
}

/// The tools of the Task Board.
pub(crate) struct TaskTools {
    pub tasks: Arc<Tasks>,
}

fn string() -> Value {
    json!({"type": "string"})
}

/// An actor given as text or as `{ kind, id }`.
pub(crate) fn actor_param(description: &str) -> Value {
    json!({
        "description": description,
        "anyOf": [
            {"type": "string"},
            {"type": "object", "properties": {"kind": {"type": "string", "enum": ["bot", "person", "external"]}, "id": {"type": "string"}}, "required": ["kind", "id"], "additionalProperties": false}
        ]
    })
}

/// The properties task_create and task_update share (`ties`).
fn ties() -> Map {
    let work_type = json!({"type": "string", "maxLength": 160, "description": "Delegation rule category, e.g. code or audit."});
    let confirm = json!({"type": "boolean", "description": "Only on owner request, ask approval once for this model (required) and effort. Not a grant."});
    let mut out = Map::new();
    let mut add = |key: &str, value: Value| {
        out.insert(key.into(), value);
    };
    add(
        "depends_on",
        json!({"type": "array", "items": string(), "maxItems": MAX_DEPENDS, "description": "Your prerequisite task IDs. Once all are Done, auto-start with their results. [] clears."}),
    );
    add("parent", json!({"type": "string", "description": "Parent task or Epic ID. Empty string clears."}));
    add("project", json!({"type": "string", "description": "Project name or ID. Empty string clears."}));
    add(
        "attachments",
        json!({"type": "array", "items": string(), "maxItems": bk_talk::canvas::MAX_ATTACHMENTS, "description": "Full paths to existing files. [] clears."}),
    );
    add(
        "pipeline",
        json!({"type": "string", "description": "Name or ID. Software requires approval at Spec and Ship; Software (Autonomous) does not. Starts at stage one. Epics pass it to new tasks. Omit to inherit from Epic or project, or use \"none\" for plain lanes."}),
    );
    add("verifier", actor_param("Bot or person who runs a pipeline's Verify stage (defaults to the assignee)."));
    add("model", json!({"type": "string", "description": "Task only: provider/model or model name. Empty string clears."}));
    add("reasoning_effort", json!({"type": "string", "description": "Effort supported by the task model."}));
    add("work_type", work_type);
    add("confirm_override", confirm);
    out
}

/// A tool's parameters: `{ type: "object", properties, required, additionalProperties: false }`.
fn parameters(properties: Map, required: &[&str]) -> Value {
    json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false})
}

fn props(items: Vec<(&str, Value)>) -> Map {
    items.into_iter().map(|(key, value)| (key.to_owned(), value)).collect()
}

impl ToolSource for TaskTools {
    fn tools(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> Vec<Tool> {
        let created = Arc::new(AtomicUsize::new(0));
        #[allow(clippy::type_complexity)]
        let make = |name: &'static str,
                    description: String,
                    properties: Map,
                    required: &[&str],
                    run: fn(Arc<Tasks>, Arc<AtomicUsize>, Scene, Use) -> bk_core::BoxFuture<Result<Value>>| {
            let tasks = self.tasks.clone();
            let created = created.clone();
            Tool::new(name, description, parameters(properties, required), move |used: Use| {
                let (tasks, created) = (tasks.clone(), created.clone());
                async move {
                    let scene = Scene::open(&used.ws, &used.turn, name)?;
                    // A plain sentence (the person declined) goes as it is.
                    match run(tasks, created, scene, used).await? {
                        Value::String(text) => Ok(Answer::Text(text)),
                        other => Ok(Answer::Text(js::stringify(&other))),
                    }
                }
            })
            .family("tasks")
        };
        let mut create = props(vec![
            ("title", string()),
            ("details", string()),
            (
                "kind",
                json!({"type": "string", "enum": KINDS, "description": "Use \"task\" (default) for a runnable work item or \"epic\" for an effort-wide container of child tasks."}),
            ),
            ("bot", string()),
            ("assignee", actor_param("Bot or person assigned to do the work: name, \"self\", \"owner\", or { kind: \"bot\"|\"person\", id }.")),
            ("priority", json!({"type": "string", "enum": PRIORITIES})),
            ("status", json!({"type": "string", "enum": ["later", "ready"]})),
            (
                "review",
                json!({"type": "string", "enum": REVIEW_MODES, "description": "Legacy review mode: \"creator\" (default for bots), \"bot\", \"auto\", or \"person\"."}),
            ),
            ("orchestrator", actor_param("Bot or person (name, \"self\", \"owner\", or { kind, id }) who orchestrates this task or Epic.")),
            (
                "reviewer",
                json!({"type": "string", "description": "Legacy single reviewer/orchestrator bot name (or \"self\"). Prefer reviewers for multi-reviewer lists."}),
            ),
            (
                "reviewers",
                json!({"type": "array", "items": actor_param("Reviewer bot or person"), "description": "List of reviewer bots and/or people (names, \"owner\", or { kind, id })."}),
            ),
            (
                "review_rule",
                json!({"type": "string", "enum": REVIEW_RULES, "description": "Whether \"all\" reviewers must approve (default) or \"any\" one reviewer suffices."}),
            ),
            ("target_date", json!({"type": "string", "description": "Optional target date (YYYY-MM-DD), typically on Epics."})),
        ]);
        create.extend(ties());
        let mut update = props(vec![
            ("id", string()),
            ("title", string()),
            ("details", string()),
            ("kind", json!({"type": "string", "enum": KINDS})),
            ("priority", json!({"type": "string", "enum": PRIORITIES})),
            ("status", json!({"type": "string", "enum": ["later", "ready", "review", "done", "archived"]})),
            ("bot", string()),
            ("assignee", actor_param("Bot or person assigned to do the work (or empty string to clear).")),
            ("review", json!({"type": "string", "enum": REVIEW_MODES})),
            ("orchestrator", actor_param("Bot or person (name, \"self\", \"owner\", { kind, id }, or empty string to clear).")),
            ("reviewer", json!({"type": "string", "description": "Legacy single reviewer/orchestrator bot name, \"self\", or empty string to clear."})),
            (
                "reviewers",
                json!({"type": "array", "items": actor_param("Reviewer bot or person"), "description": "Replace the reviewers list with these bots and/or people (empty list clears)."}),
            ),
            ("review_rule", json!({"type": "string", "enum": REVIEW_RULES, "description": "\"all\" (default) or \"any\"."})),
            ("target_date", json!({"type": "string", "description": "Target date (YYYY-MM-DD) or empty string to clear."})),
            ("note", json!({"type": "string", "description": "Feedback or reason for moving the task (used when sending work back to ready or reopening)."})),
            (
                "stage",
                json!({"type": "string", "description": "Move a task in a pipeline to this stage (its name or id, or \"done\"). At a gate you review, prefer status done (approve) or ready with a note (send back)."}),
            ),
        ]);
        update.extend(ties());
        vec![
            make(
                "task_create",
                "Create a Task Board job (not an in-chat update_plan checklist) or Epic. A bot task marked \"ready\" starts background work in its own chat when the bot has room. \"later\" queues it. A person gets it in their Inbox. \
                 An Epic has its own orchestration chat. Set parent on child tasks to group them and inherit the orchestrator. Legacy bot, reviewer and review still work. \
                 Tasks created by tasks or routines default to Later. An owner-approved routine can opt in to ready bot tasks."
                    .into(),
                create,
                &["title"],
                |tasks, created, scene, used| Box::pin(async move { tasks.tool_create(&created, scene, used).await }),
            ),
            make(
                "task_list",
                "Show tasks and Epics on the board that are given to you, created by you, or orchestrated/reviewed by you, with their status, priority, project, Epic progress, bot, reviewer/orchestrator, updates, result and problem. Use task_interject to send a live update or correction to a running task instead of hunting for its chat id. To watch a task on a schedule, don't poll with this from an instructions routine: use workflow_create with a task trigger, or a routine script that reads `botkins tasks list --json` and wakes you (followUp) only when a status changes.".into(),
                props(vec![
                    ("kind", json!({"type": "string", "enum": KINDS})),
                    ("project", json!({"type": "string", "description": "Optional project name or id filter."})),
                    ("parent", json!({"type": "string", "description": "Optional parent Epic/task id filter."})),
                ]),
                &[],
                |tasks, _, scene, used| Box::pin(async move { tasks.tool_list(scene, used) }),
            ),
            make(
                "task_interject",
                "Send a live update or correction directly to a Task Board job (never hunt for the task's chat id or shell out to `botkins chat`). Allowed only for the task's creator, orchestrator, reviewers, or owner. \
                 While the assignee's turn is running, updates steer it in arrival order. Running tools may delay delivery. \
                 When idle, between stages or waiting at a gate, it queues onto the task and lands in the top Updates section of the next turn or stage prompt."
                    .into(),
                props(vec![
                    ("id", json!({"type": "string", "description": "Task id from task_list."})),
                    ("text", json!({"type": "string", "description": "Update or correction text (up to 4,000 characters)."})),
                    ("kind", json!({"type": "string", "enum": ["update", "correction"], "description": "Whether this is a general update (default) or a correction."})),
                ]),
                &["id", "text"],
                |tasks, _, scene, used| Box::pin(async move { tasks.tool_interject(scene, used).await }),
            ),
            make(
                "task_update",
                "Update a Task Board job or Epic you own, created, review, or orchestrate; setting status to \"ready\" on a bot-assigned task can automatically start background work. To send work back, set status \"ready\" with a note; the same bot continues in the same chat. \
                 Works on running tasks too for details (sends a short diff live), title, priority, attachments, target_date, and reviewers; use task_interject for a free-form mid-turn update or correction instead of hunting for its chat id. Changing assignee or model on a running task is still refused until it stops. \
                 Only a configured reviewer, orchestrator, or creator bot may accept (done) or send back (ready/later) a bot-reviewed task waiting in Review. \
                 The task you are working on right now needs no status from you: it moves to Review by itself when your reply ends, with your reply as its result."
                    .into(),
                update,
                &["id"],
                |tasks, _, scene, used| Box::pin(async move { tasks.tool_update(scene, used).await }),
            ),
        ]
    }
}

/// What a tool call has of the bot it names: `botByName`.
impl Cx<'_> {
    /// A bot by id or name; `self` and `me` are the caller. Nothing for an empty name.
    pub fn bot_by_name(&self, me: &Bot, name: &Value) -> Result<Option<String>> {
        if !truthy(name) {
            return Ok(None);
        }
        let given = js::string(name);
        let trimmed = js::trim(&given);
        if trimmed.is_empty() {
            return Ok(None);
        }
        let lower = trimmed.to_lowercase();
        if lower == "self" || lower == "me" {
            return Ok(Some(me.id.clone()));
        }
        match self.st.bots().iter().find(|bot| bot.id == trimmed || bot.name.to_lowercase() == lower) {
            Some(found) => Ok(Some(found.id.clone())),
            None => {
                Err(Error::new(format!("No bot is named {given}. Bots: {}", self.st.bots().iter().map(|bot| bot.name.as_str()).collect::<Vec<_>>().join(", "))))
            }
        }
    }

    fn person_matching(&self, wanted: &str) -> Option<String> {
        let lower = wanted.to_lowercase();
        self.people().into_iter().find(|person| person.id == wanted || person.name.to_lowercase() == lower).map(|person| person.id)
    }

    /// `{ kind: "bot", id: botByName(name) }`: a name that is blank gives an actor that fails the checks.
    pub fn bot_actor(&self, me: &Bot, name: &Value, label: &str) -> Result<Option<Actor>> {
        match self.bot_by_name(me, name)? {
            Some(id) => Ok(Some(Actor::new("bot", id))),
            None => self.check_actor(&json!({"kind": "bot", "id": null}), label),
        }
    }

    /// An actor a bot names: `"self"`, `"owner"`, `"bot:name"`, `"person:name"`, `"external:id"`, a bot's or person's name, or `{ kind, id }`.
    /// Nothing for an empty reference.
    pub fn actor_by_ref(&self, me: &Bot, reference: &Value, label: &str) -> Result<Option<Actor>> {
        if reference.is_null() || reference.as_str() == Some("") {
            return Ok(None);
        }
        let owner = || Some(Actor::new("person", "owner"));
        let bot_of = |name: &Value| self.bot_actor(me, name, label);
        if reference.is_object() {
            if reference.text("kind") == Some("bot") && reference.at("id").is_string() {
                return bot_of(reference.at("id"));
            }
            if reference.text("kind") == Some("person") {
                let raw = reference.text("id").map(js::trim).unwrap_or_default();
                let lower = raw.to_lowercase();
                if raw.is_empty() || matches!(lower.as_str(), "owner" | "person" | "me") {
                    return Ok(owner());
                }
                if let Some(id) = self.person_matching(raw) {
                    return Ok(Some(Actor::new("person", id)));
                }
                return self.check_actor(&json!({"kind": "person", "id": raw}), label);
            }
            return self.check_actor(reference, label);
        }
        let given = js::string(reference);
        let trimmed = js::trim(&given);
        if trimmed.is_empty() {
            return Ok(None);
        }
        let lower = trimmed.to_lowercase();
        if lower == "self" || lower == "me" {
            return Ok(Some(Actor::new("bot", me.id.clone())));
        }
        if lower == "owner" || lower == "person" {
            return Ok(owner());
        }
        if lower.starts_with("bot:") {
            return bot_of(&Value::from(js::slice(trimmed, 4, js::len(trimmed))));
        }
        if lower.starts_with("external:") {
            return self.check_actor(&self.external_ref(trimmed, false)?, label);
        }
        if lower.starts_with("person:") {
            let raw = js::trim(js::slice(trimmed, 7, js::len(trimmed)));
            let lower = raw.to_lowercase();
            if raw.is_empty() || lower == "owner" || lower == "person" {
                return Ok(owner());
            }
            if let Some(id) = self.person_matching(raw) {
                return Ok(Some(Actor::new("person", id)));
            }
            return self.check_actor(&json!({"kind": "person", "id": raw}), label);
        }
        if let Some(bot) = self.st.bots().iter().find(|bot| bot.id == trimmed || bot.name.to_lowercase() == lower) {
            return Ok(Some(Actor::new("bot", bot.id.clone())));
        }
        if let Some(id) = self.person_matching(trimmed) {
            return Ok(Some(Actor::new("person", id)));
        }
        let found = self.external_ref(trimmed, trimmed.starts_with('@'))?;
        if !found.is_null() {
            return self.check_actor(&found, label);
        }
        Err(Error::new(format!(
            "No bot, person, or external agent matched {trimmed}. Bots: {}",
            self.st.bots().iter().map(|bot| bot.name.as_str()).collect::<Vec<_>>().join(", ")
        )))
    }

    /// `findExternalPrincipalByRef`: nothing when outside agents are off or none matches.
    fn external_ref(&self, reference: &str, allow_name: bool) -> Result<Value> {
        if !self.me.links.external.enabled() {
            return Ok(Value::Null);
        }
        self.me.links.external.find_principal(&Value::from(reference), allow_name)
    }

    /// An actor as a tool shows it: `{ kind, id, name }`.
    pub fn actor_view(&self, actor: &Value) -> Value {
        let Ok(Some(norm)) = normalize_actor(Some(actor), false, "actor") else { return Value::Null };
        let name = self.actor_label(&norm.to_value()).unwrap_or_else(|| norm.id.clone());
        json!({"kind": norm.kind, "id": norm.id, "name": name})
    }

    /// A project by name or id, checked against what the bot may use. `None` is not given, `Some(None)` takes the project away.
    pub fn project_by_ref(&self, bot: &Bot, reference: Option<&Value>, for_bot: Option<&Bot>) -> Result<Option<Option<String>>> {
        let Some(reference) = reference else { return Ok(None) };
        let given = js::string(reference);
        if reference.is_null() || js::trim(&given).is_empty() {
            return Ok(Some(None));
        }
        let needle = js::trim(&given).to_lowercase();
        let projects = self.st.docs(Docs::Projects);
        let Some(found) = projects.iter().find(|p| p.at("id") == reference || p.text("name").unwrap_or_default().to_lowercase() == needle) else {
            let names: Vec<&str> = projects.iter().filter(|p| rules::can_use_project(self.st, bot, p)).map(|p| p.text("name").unwrap_or_default()).collect();
            return Err(Error::new(format!(
                "No project matched {given}{}",
                if names.is_empty() { ".".to_owned() } else { format!(". Projects: {}", names.join(", ")) }
            )));
        };
        if let Some(refusal) = rules::project_refusal(self.st, bot, Some(found)) {
            return Err(Error::new(refusal));
        }
        if let Some(refusal) = for_bot.and_then(|other| rules::project_refusal(self.st, other, Some(found))) {
            return Err(Error::new(refusal));
        }
        Ok(Some(found.text("id").map(str::to_owned)))
    }

    /// The tasks a bot names to tie one to: its own, ones it made, or ones it orchestrates or reviews.
    fn own_task(&self, bot: &Bot, id: &Value) -> Result<Value> {
        let key = id.as_str().map_or_else(|| id.clone(), |text| Value::from(js::trim(text)));
        let found = self.get(&key)?;
        if !self.can_manage(&bot.id, &found) {
            return Err(Error::new("You can only tie a task to your own tasks, or to ones you created or orchestrate."));
        }
        Ok(found.at("id").clone())
    }

    /// `tiesFrom`: `{ dependsOn?, parentId? }` of `depends_on` and `parent`.
    pub fn ties_from(&self, bot: &Bot, args: &Value) -> Result<Map> {
        let mut out = Map::new();
        let waits = args.has("depends_on").then(|| args.at("depends_on"));
        if let Some(waits) = waits
            && !waits.is_array()
        {
            return Err(Error::new("Give depends_on as a list of task ids."));
        }
        if let Some(waits) = waits {
            let ids = waits.as_array().into_iter().flatten().map(|id| self.own_task(bot, id)).collect::<Result<Vec<_>>>()?;
            out.insert("dependsOn".into(), Value::Array(ids));
        }
        if args.has("parent") {
            let parent = args.at("parent");
            let id = if parent.is_null() || parent.as_str() == Some("") { Value::Null } else { self.own_task(bot, parent)? };
            out.insert("parentId".into(), id);
        }
        Ok(out)
    }

    /// A task as a bot reads it (`view`), with fields in the order the board builds them.
    pub fn task_view(&self, task: &Value) -> Value {
        let brief = |t: &Value| {
            let mut out = Map::new();
            out.insert("id".into(), t.at("id").clone());
            out.insert("title".into(), t.at("title").clone());
            out.insert("status".into(), t.at("status").clone());
            if t.text("kind") == Some("epic") {
                out.insert("kind".into(), "epic".into());
            }
            Value::Object(out)
        };
        let is_epic = task.text("kind") == Some("epic");
        let project = task.filled("projectId").and_then(|id| self.project(Some(id)));
        let parent = task.filled("parentId").and_then(|id| self.find(id));
        let waits: Vec<Value> = task.list("dependsOn").iter().filter_map(|id| id.as_str().and_then(|id| self.find(id))).collect();
        let open = self.waiting_on(task);
        let parts = self.subtasks(task);
        let assignee = task_assignee(Some(task));
        let orchestrator = task_orchestrator(Some(task));
        let reviewers = self.reviewers_of_task(task);
        let mut out = Map::new();
        let mut put = |key: &str, value: Value| {
            out.insert(key.into(), value);
        };
        let put_present = |out: &mut Map, key: &str| {
            if let Some(value) = task.as_object().and_then(|o| o.get(key)) {
                out.insert(key.into(), value.clone());
            }
        };
        put("id", task.at("id").clone());
        if is_epic {
            put("kind", "epic".into());
        }
        put("title", task.at("title").clone());
        put("status", task.at("status").clone());
        put("priority", task.at("priority").clone());
        if !is_epic {
            put("bot", task.text("botId").and_then(|id| self.bot_name(id)).unwrap_or_else(|| "anyone".into()).into());
        }
        if let Some(actor) = &assignee {
            put("assignee", self.actor_view(&actor.to_value()));
        }
        let created_by = task.at("createdBy");
        if !created_by.is_null() {
            put(
                "createdBy",
                if created_by.as_str() == Some("person") {
                    created_by.clone()
                } else {
                    created_by.as_str().and_then(|id| self.bot_name(id)).map_or_else(|| created_by.clone(), Value::from)
                },
            );
        }
        let model = task.at("model");
        if truthy(model) {
            let effort = model.text("reasoningEffort").filter(|e| !e.is_empty()).map(|e| format!(" ({e})")).unwrap_or_default();
            put("model", format!("{}/{}{effort}", js::string(model.at("provider")), js::string(model.at("model"))).into());
        }
        let router = task.at("routerPolicy");
        if truthy(router) {
            let depth = router.whole("depth").filter(|d| *d != 0).map(|d| format!(", depth {d}")).unwrap_or_default();
            put("router", format!("{}{depth}", js::string(router.at("level"))).into());
        }
        if truthy(task.at("review")) {
            put("review", task.at("review").clone());
        }
        if let Some(actor) = &orchestrator {
            put("orchestrator", self.actor_label(&actor.to_value()).unwrap_or_else(|| actor.id.clone()).into());
            put("orchestratorActor", self.actor_view(&actor.to_value()));
        }
        if !reviewers.is_empty() {
            put("reviewers", Value::Array(reviewers.iter().map(|r| self.actor_view(&r.to_value())).collect()));
        }
        if truthy(task.at("reviewRule")) {
            put("reviewRule", task.at("reviewRule").clone());
        }
        if task.at("reviewDecisions").as_object().is_some_and(|decisions| !decisions.is_empty()) {
            put("reviewDecisions", task.at("reviewDecisions").clone());
        }
        if let Some(id) = task.filled("reviewerBotId") {
            put("reviewer", self.bot_name(id).unwrap_or_else(|| id.to_owned()).into());
        }
        if truthy(task.at("targetDate")) {
            put("targetDate", task.at("targetDate").clone());
        }
        if let Some(project) = &project {
            put("project", project.at("name").clone());
            put("projectId", project.at("id").clone());
        }
        if let Some(parent) = &parent {
            put("parent", brief(parent));
        }
        if !waits.is_empty() {
            put("dependsOn", Value::Array(waits.iter().map(brief).collect()));
        }
        // Said in words too, so a Ready task that doesn't start isn't taken for stuck.
        if !open.is_empty() && task.text("status") == Some("ready") {
            let names = open.iter().map(|other| format!("“{}”", js::string(other.at("title")))).collect::<Vec<_>>().join(", ");
            put("waiting", format!("It starts once {names} {} Done.", if open.len() > 1 { "are" } else { "is" }).into());
        }
        if is_epic {
            put("progress", self.epic_progress(task));
        }
        if !parts.is_empty() {
            put("subtasks", Value::Array(parts.iter().take(20).map(brief).collect()));
        }
        for key in ["orchestrationChatId", "reviewChatId"] {
            if truthy(task.at(key)) {
                put(key, task.at(key).clone());
            }
        }
        if !task.list("attachments").is_empty() {
            put("attachments", task.at("attachments").clone());
        }
        put_present(&mut out, "result");
        put_present(&mut out, "problem");
        let tail = |key: &str| {
            let list = task.list(key);
            Value::Array(list[list.len().saturating_sub(10)..].to_vec())
        };
        if !task.list("updates").is_empty() {
            out.insert("updates".into(), tail("updates"));
        }
        if truthy(task.at("seenUpdateId")) {
            out.insert("seenUpdateId".into(), task.at("seenUpdateId").clone());
        }
        if !task.list("history").is_empty() {
            out.insert("history".into(), tail("history"));
        }
        // Its pipeline, stage and open gate ("task-pipelines-v1"), or an Epic's bound pipeline.
        if let Some(Value::Object(summary)) = self.pipeline_summary(task) {
            out.extend(summary);
        }
        if is_epic && let Some(id) = task.filled("pipelineId") {
            let name = self.find_pipeline(id).and_then(|p| p.text("name").map(str::to_owned)).unwrap_or_else(|| id.to_owned());
            out.insert("pipeline".into(), name.into());
        }
        Value::Object(out)
    }
}

impl Tasks {
    /// `task_list`: the tasks a bot manages, or a member's or an outside agent's view of them.
    pub(crate) fn tool_list(self: &Arc<Self>, scene: Scene, used: Use) -> Result<Value> {
        let args = if used.args.is_object() { used.args.clone() } else { Value::Object(Map::new()) };
        let (kind, parent) = (args.at("kind"), args.at("parent"));
        self.with(&used.ws, |cx| {
            let people = used.ws.people(cx.st);
            let (member, allowed) = scene.turn.see(cx.st, |chat| {
                let grants = people.grants(chat, &scene.turn.sender);
                (grants.is_member(), cx.all().iter().map(|t| grants.task(t)).collect::<Vec<_>>())
            });
            let project = args.has("project").then(|| args.at("project"));
            let project_id = cx.project_by_ref(&scene.bot, project, None)?;
            let kind_fits = |t: &Value| !truthy(kind) || t.text("kind").unwrap_or("task") == js::string(kind);
            let project_fits = |t: &Value| match &project_id {
                None => true,
                Some(None) => t.has("projectId") && t.at("projectId").is_null(),
                Some(Some(id)) => t.text("projectId") == Some(id.as_str()),
            };
            let parent_fits = |t: &Value| !truthy(parent) || t.at("parentId") == parent;
            // What a member sees names each field that is there; what an outside agent sees only those that hold something.
            let short = |t: &Value, kept: &dyn Fn(&Value) -> bool| {
                let mut out = Map::new();
                for key in ["id", "title", "status", "priority", "projectId", "result"] {
                    if let Some(value) = t.as_object().and_then(|o| o.get(key)).filter(|v| kept(v) || matches!(key, "id" | "title" | "status" | "priority")) {
                        out.insert(key.into(), value.clone());
                    }
                }
                Value::Object(out)
            };
            let listed: Vec<Value> = if scene.run.extra.truthy("inbox") {
                let run = Value::Object(scene.run.extra.clone());
                let reader = |t: &Value| self.links.external.check_read_tool(cx.st, &scene.turn.chat_id, &run, "task.read", id_of(t), t.filled("projectId"));
                cx.all()
                    .iter()
                    .filter(|t| t.text("status") != Some("archived") && reader(t))
                    .filter(|t| kind_fits(t) && project_fits(t) && parent_fits(t))
                    .take(50)
                    .map(|t| short(t, &truthy))
                    .collect()
            } else if member {
                cx.all()
                    .iter()
                    .zip(&allowed)
                    .filter(|(t, ok)| **ok && cx.can_manage(&scene.bot.id, t) && t.text("status") != Some("archived"))
                    .map(|(t, _)| t)
                    .filter(|t| project_fits(t) && kind_fits(t))
                    .take(50)
                    .map(|t| short(t, &|_| true))
                    .collect()
            } else {
                cx.all()
                    .iter()
                    .filter(|t| cx.can_manage(&scene.bot.id, t))
                    .filter(|t| kind_fits(t) && project_fits(t) && parent_fits(t))
                    .take(50)
                    .map(|t| cx.task_view(t))
                    .collect()
            };
            Ok(Value::Array(listed))
        })
    }

    /// `task_interject`: a live update or correction for a task, from the bot.
    pub(crate) async fn tool_interject(self: &Arc<Self>, scene: Scene, used: Use) -> Result<Value> {
        let args = &used.args;
        let kind = if args.has("kind") && !args.at("kind").is_null() { args.at("kind").clone() } else { Value::from("update") };
        let by = json!({"kind": "bot", "id": scene.bot.id});
        let id = args.at("id").as_str().unwrap_or_default();
        let res = self.interject(id, args.at("text"), &by, &kind).await?;
        let mut out = self.with(&used.ws, |cx| cx.task_view(res.at("task")));
        out.put("update", res.at("update").clone());
        out.put("delivery", res.at("delivery").clone());
        if truthy(res.at("deliveryNote")) {
            out.put("deliveryNote", res.at("deliveryNote").clone());
        }
        Ok(out)
    }
}

/// How many tasks one reply may create (`PER_TURN`), shared by its calls.
pub(crate) fn within_turn(created: &AtomicUsize) -> Result<()> {
    if created.load(Ordering::SeqCst) >= PER_TURN {
        return Err(Error::new("Create at most ten tasks per reply."));
    }
    Ok(())
}

/// What the person is shown of a bot's words in a question: control characters written as their numbers.
pub(crate) fn shown(text: &str) -> String {
    shown_text(text)
}

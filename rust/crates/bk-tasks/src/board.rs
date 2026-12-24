//! Saving, moving, reviewing and removing tasks, and the ties between them.
//!
//! Follows the middle of desktop/desktop/tasks.mjs: `links`, `tie`, `save`, `move`, `review`,
//! `remove`, `removeBot`.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, uuid};
use bk_core::rules;
use bk_state::{Docs, State};
use bk_team::task_roles::{
    Actor, REVIEW_RULES, TaskContext, member_can_interject_task, normalize_actor, normalize_actor_list, same_actor, task_assignee, task_orchestrator,
    task_reviewers,
};

/// What a new task's id is handed to before the task is written.
pub(crate) type Commit = dyn FnMut(&mut State, &str) -> Result<()>;

use crate::{
    cx::{Cx, ancestor_epic_in, with_context_in},
    pipeline_rules::SOFTWARE_AUTONOMOUS_PIPELINE_ID,
    text::{KINDS, MAX_DEPENDS, MAX_DEPTH, PRIORITIES, REVIEW_MODES, body, target_date_field, task_model_field, text_field},
    util::{id_of, is_bot},
};

/// How a move is asked for.
#[derive(Clone, Default)]
pub struct MoveOpts {
    /// Who moves it: "person", a bot's id, a member's id.
    pub by: Option<Value>,
    pub note: Value,
    /// Lets a task leave Working (the person's own turn in the task's chat ended it).
    pub allow_working: bool,
    pub external_lineage: Option<Value>,
}

/// What `links` found for a task's ties: a field that is null is taken away.
pub(crate) type TieSet = Map;

/// The ties asked for: `None` is untouched, `Some(null)` takes the tie away.
#[derive(Clone, Copy, Default)]
pub(crate) struct Ties<'a> {
    pub project: Option<&'a Value>,
    pub parent: Option<&'a Value>,
    pub depends: Option<&'a Value>,
}

/// Whether an actor (owner, creator, orchestrator, or reviewer) may interject updates onto `task`, as the state `st` has it.
pub(crate) fn can_interject_in(st: &State, actor: &Value, task: &Value) -> bool {
    if !crate::cx::truthy(actor) || matches!(actor.as_str(), Some("person" | "owner" | "system")) {
        return true;
    }
    if let Some(id) = actor.as_str() {
        if is_bot(st, id) {
            return can_interject_in(st, &json!({"kind": "bot", "id": id}), task);
        }
        return with_context_in(st, task, |context| member_can_interject_task(Some(task), Some(id), context));
    }
    let Some(norm) = normalize_actor(Some(actor), false, "actor").ok().flatten() else { return false };
    if norm.kind == "person" {
        return with_context_in(st, task, |context| member_can_interject_task(Some(task), Some(&norm.id), context));
    }
    let epic = ancestor_epic_in(st, task);
    let id = norm.id.as_str();
    let value = norm.to_value();
    if task.text("createdBy") == Some(id) || task.text("orchestratorBotId") == Some(id) || same_actor(Some(task.at("orchestrator")), Some(&value)) {
        return true;
    }
    if let Some(epic) = &epic
        && (epic.text("createdBy") == Some(id) || epic.text("orchestratorBotId") == Some(id) || same_actor(Some(epic.at("orchestrator")), Some(&value)))
    {
        return true;
    }
    if task.text("reviewerBotId") == Some(id) || task.list("reviewers").iter().any(|r| same_actor(Some(r), Some(&value))) {
        return true;
    }
    with_context_in(st, task, |context| task_reviewers(Some(task), context)).iter().any(|r| same_actor(Some(&r.to_value()), Some(&value)))
}

impl Cx<'_> {
    /// Whether an actor (owner, creator, orchestrator, or reviewer) may interject updates onto `task`.
    pub fn can_interject(&self, actor: &Value, task: &Value) -> bool {
        can_interject_in(self.st, actor, task)
    }

    /// A task's ties, checked, as what to set on it. `id` is the task's own (none for a new one), `bot` the bot it will have.
    pub fn links(&self, id: Option<&str>, bot: Option<&str>, ties: Ties) -> Result<TieSet> {
        let current = id.map(|id| self.get(&Value::from(id))).transpose()?;
        let mut out = Map::new();
        let project_ref: Value = match ties.project {
            Some(value) => value.clone(),
            None => current.as_ref().map_or(Value::Null, |current| current.at("projectId").clone()),
        };
        if !project_ref.is_null() {
            let found = self.st.docs(Docs::Projects).iter().find(|p| p.at("id") == &project_ref).cloned();
            match found {
                None => {
                    // A project that is gone is no reason to refuse an edit of something else.
                    if ties.project.is_some() {
                        return Err(Error::new("This project no longer exists."));
                    }
                    out.insert("projectId".into(), Value::Null);
                }
                Some(found) => {
                    if let Some(bot) = bot.and_then(|bot| self.st.bot(bot))
                        && !rules::can_use_project(self.st, bot, &found)
                    {
                        return Err(Error::new(rules::project_refusal(self.st, bot, Some(&found)).unwrap_or_default()));
                    }
                    if ties.project.is_some() {
                        out.insert("projectId".into(), found.at("id").clone());
                    }
                }
            }
        } else if ties.project.is_some() {
            out.insert("projectId".into(), Value::Null);
        }
        if let Some(parent) = ties.parent {
            if parent.is_null() {
                out.insert("parentId".into(), Value::Null);
            } else {
                let parent = self.get(parent)?;
                let mut depth = 1;
                let mut at = Some(parent.clone());
                while let Some(each) = at {
                    if id.is_some() && each.text("id") == id {
                        return Err(Error::new("A task can't be a part of itself, or of one of its own parts."));
                    }
                    depth += 1;
                    if depth > MAX_DEPTH {
                        return Err(Error::new(format!("Tasks nest up to {MAX_DEPTH} deep.")));
                    }
                    at = if each.truthy("parentId") { self.all().iter().find(|t| t.at("id") == each.at("parentId")).cloned() } else { None };
                }
                out.insert("parentId".into(), parent.at("id").clone());
            }
        }
        if let Some(depends) = ties.depends {
            let list = match depends {
                Value::Null => &[][..],
                Value::Array(list) if list.iter().all(Value::is_string) => list.as_slice(),
                _ => return Err(Error::new("Give the tasks to wait on as a list of ids.")),
            };
            let mut ids: Vec<Value> = Vec::new();
            for each in list {
                if !ids.contains(each) {
                    ids.push(each.clone());
                }
            }
            if ids.len() > MAX_DEPENDS {
                return Err(Error::new(format!("A task waits on up to {MAX_DEPENDS} others.")));
            }
            for each in &ids {
                self.get(each)?;
            }
            // Following what each one waits on must never come back to this task.
            let mut seen: Vec<Value> = Vec::new();
            for each in &ids {
                self.walk_waits(each, id, &mut seen)?;
            }
            out.insert("dependsOn".into(), if ids.is_empty() { Value::Null } else { Value::Array(ids) });
        }
        Ok(out)
    }

    fn walk_waits(&self, at: &Value, own: Option<&str>, seen: &mut Vec<Value>) -> Result<()> {
        if own.is_some() && at.as_str() == own {
            return Err(Error::new("These tasks would wait on each other. A task can't wait on itself, or on one that waits on it."));
        }
        if seen.contains(at) {
            return Ok(());
        }
        seen.push(at.clone());
        if let Some(task) = self.all().iter().find(|t| t.at("id") == at) {
            for next in task.list("dependsOn") {
                self.walk_waits(next, own, seen)?;
            }
        }
        Ok(())
    }

    /// Sets what `links` answered: a null takes the tie away. A change to what the task waits on is a
    /// line of its history, so the board says why a Ready task has not started.
    pub fn tie(&mut self, task: &mut Value, links: &TieSet, by: &Value) {
        let before = join(task.list("dependsOn"));
        // A move must not give the new project the old project's notes, or expose later task edits to the old project.
        if task.truthy("projectId") && links.contains_key("projectId") && task.at("projectId") != links.at("projectId") {
            self.me.links.notes.remove_task(task, true);
        }
        for (key, value) in links {
            if value.is_null() {
                task.drop_field(key);
            } else {
                task.put(key, value.clone());
            }
        }
        let waits = task.list("dependsOn").to_vec();
        if join(&waits) == before {
            return;
        }
        let titles: Vec<String> =
            waits.iter().map(|id| format!("“{}”", self.all().iter().find(|t| t.at("id") == id).and_then(|t| t.text("title")).unwrap_or("a task"))).collect();
        let status = task.text("status").unwrap_or_default().to_owned();
        let note = if titles.is_empty() {
            "Waits on no other task now.".to_owned()
        } else {
            format!("Waits on {}: it starts when {} Done.", titles.join(", "), if titles.len() > 1 { "they are" } else { "it is" })
        };
        self.record_history(task, &status, &status, by, &note, None);
    }

    /// The task's own files and its Epic's (without repeats, the task's first, at most ten).
    pub fn effective_attachments(&self, task: &Value) -> Vec<Value> {
        let mut seen: Vec<String> = Vec::new();
        let mut out: Vec<Value> = Vec::new();
        let mut add = |list: &[Value]| {
            for file in list {
                let Some(path) = file.filled("path") else { continue };
                if seen.iter().any(|s| s == path) || out.len() >= bk_talk::canvas::MAX_ATTACHMENTS {
                    continue;
                }
                seen.push(path.to_owned());
                out.push(file.clone());
            }
        };
        add(task.list("attachments"));
        if let Some(epic) = self.ancestor_epic(task) {
            add(epic.list("attachments"));
        }
        out
    }

    /// Saves a task: a change when `input` has an `id`, else a new one. Gives the task's id.
    ///
    /// `confirmed` is the owner's yes to a model a bot chose (`confirmedChoice`); `commit_new` is the Inbox's hook that
    /// commits its backlink with a new task, before any event or dispatch.
    pub fn save(&mut self, input: &Value, created_by: &str, proposal: bool, confirmed: Option<bool>, commit_new: Option<&mut Commit>) -> Result<String> {
        let c = Checked::read(self, input, created_by, proposal, confirmed)?;
        let by = Value::from(created_by);
        if let Some(id) = input.filled("id") {
            let mut task = self.get(&Value::from(id))?;
            let result = self.save_existing(&mut task, &c, &by);
            self.put(&task);
            return result;
        }
        self.save_new(&c, &by, commit_new)
    }

    fn save_existing(&mut self, task: &mut Value, c: &Checked, by: &Value) -> Result<String> {
        let input = c.input;
        let created_by = c.created_by;
        let is_running = task.text("status") == Some("working") && !self.is_stopped_idle(task);
        let own_kind = task.text("kind").unwrap_or("task").to_owned();
        let next_kind = c.kind.and_then(Value::as_str).map_or(own_kind.clone(), str::to_owned);
        if is_running && c.kind.is_some() && next_kind != own_kind {
            return Err(Error::new("That task is running. Change its type when it stops."));
        }
        let current_assignee = task_assignee(Some(task));
        let next_assignee: Option<Actor> = if next_kind == "epic" {
            None
        } else if let Some(checked) = &c.assignee {
            checked.clone()
        } else if input.has("botId") {
            let id = input.at("botId");
            if crate::cx::truthy(id) { id.as_str().map(|id| Actor::new("bot", id)) } else { None }
        } else {
            current_assignee.clone()
        };
        let same = |a: &Option<Actor>, b: &Option<Actor>| same_actor(a.as_ref().map(|a| a.to_value()).as_ref(), b.as_ref().map(|a| a.to_value()).as_ref());
        if is_running && !same(&current_assignee, &next_assignee) {
            return Err(Error::new("That task is running. Change its assignee when it stops."));
        }
        if is_running
            && let Some(model) = &c.model
            && model.as_ref().unwrap_or(&Value::Null) != task.at("model")
        {
            return Err(Error::new("That task is running. Change its model when it stops."));
        }
        if is_running
            && let Some(pipeline) = c.pipeline
            && pipeline != task.at("pipelineId")
        {
            return Err(Error::new("That task is running. Change its pipeline when it stops."));
        }
        let next_reviewers: Vec<Value> = match &c.reviewers {
            Some(list) => list.iter().map(Actor::to_value).collect(),
            None => task.list("reviewers").to_vec(),
        };
        if let Some(assignee) = next_assignee.as_ref().filter(|a| a.kind == "external")
            && next_reviewers.iter().any(|r| r.text("kind") == Some("external") && r.text("id") == Some(assignee.id.as_str()))
        {
            return Err(Error::new("An external agent cannot review a task it is assigned to."));
        }
        let next_bot = next_assignee.as_ref().filter(|a| a.kind == "bot").map(|a| a.id.clone());
        let id = id_of(task).to_owned();
        let ties = c.ties();
        let links = self.links(Some(&id), next_bot.as_deref(), ties)?;
        if is_running {
            let project_changed = ties.project.is_some() && links.at("projectId") != task.at("projectId");
            let parent_changed = ties.parent.is_some() && links.at("parentId") != task.at("parentId");
            let depends_changed = ties.depends.is_some() && join(links.list_of("dependsOn")) != join(task.list("dependsOn"));
            if project_changed || parent_changed || depends_changed {
                return Err(Error::new("That task is running."));
            }
        }
        let before_edit = is_running.then(|| self.snapshot_editable_fields(task));
        let prev_reviewer = task.text("reviewerBotId").map(str::to_owned);
        // Object.assign evaluates all its values before it assigns any.
        let title = text_field(input.at("title"), 160, "task title")?;
        let details = body(input.at("body"))?;
        task.put("title", title);
        task.put("body", details);
        task.put("botId", next_bot.clone().map_or(Value::Null, Value::from));
        task.put("priority", c.priority);
        if c.kind.is_some() {
            if next_kind == "epic" {
                task.put("kind", "epic");
            } else {
                task.drop_field("kind");
            }
        }
        if let Some(review) = c.review {
            task.put("review", review.clone());
        }
        task.put("updatedAt", c.now);
        match &next_assignee {
            Some(assignee) => task.put("assignee", assignee.to_value()),
            None => task.drop_field("assignee"),
        }
        if let Some(files) = &c.attachments {
            if files.is_empty() { task.drop_field("attachments") } else { task.put("attachments", Value::Array(files.clone())) }
        }
        if let Some(date) = &c.target_date {
            match date {
                Some(date) => task.put("targetDate", date.clone()),
                None => task.drop_field("targetDate"),
            }
        }
        if let Some(verifier) = &c.verifier {
            match verifier {
                Some(verifier) => task.put("verifier", verifier.to_value()),
                None => task.drop_field("verifier"),
            }
        }
        if let Some(model) = &c.model {
            if model.as_ref().unwrap_or(&Value::Null) != task.at("model") || !task.has("model") && model.is_none() {
                if c.owner_model { task.put("ownerModel", true) } else { task.drop_field("ownerModel") }
            }
            match model {
                Some(model) => task.put("model", model.clone()),
                None => task.drop_field("model"),
            }
        }
        if let Some(work_type) = c.work_type {
            task.put("workType", work_type.clone());
        }
        if next_kind == "epic" {
            task.drop_field("shipBypassRules");
        } else if let Some(ship) = c.ship {
            if ship.is_null() { task.drop_field("shipBypassRules") } else { task.put("shipBypassRules", ship.clone()) }
        }
        let creator_review = |me: &Self, task: &Value| if me.is_bot_creator(task.at("createdBy")) { "creator" } else { "person" };
        let orchestrator_bot = input.at("orchestratorBotId");
        if let Some(checked) = &c.orchestrator {
            match checked {
                None => {
                    task.drop_field("orchestrator");
                    task.drop_field("orchestratorBotId");
                    if c.review.is_none() && task.text("review") == Some("bot") {
                        let mode = creator_review(self, task);
                        task.put("review", mode);
                    }
                }
                Some(checked) => {
                    task.put("orchestrator", checked.to_value());
                    if checked.kind == "bot" {
                        task.put("orchestratorBotId", checked.id.clone());
                        if c.review.is_none() && c.reviewers.is_none() && next_kind != "epic" && task.text("review") != Some("auto") {
                            task.put("review", "bot");
                        }
                    } else {
                        task.drop_field("orchestratorBotId");
                    }
                }
            }
        } else if input.has("orchestratorBotId") {
            if orchestrator_bot.is_null() {
                task.drop_field("orchestratorBotId");
                if task.at("orchestrator").text("kind") == Some("bot") {
                    task.drop_field("orchestrator");
                }
                if c.review.is_none() && task.text("review") == Some("bot") {
                    let mode = creator_review(self, task);
                    task.put("review", mode);
                }
            } else {
                task.put("orchestratorBotId", orchestrator_bot.clone());
                task.put("orchestrator", json!({"kind": "bot", "id": orchestrator_bot}));
                if c.review.is_none() && c.reviewers.is_none() && next_kind != "epic" && task.text("review") != Some("auto") {
                    task.put("review", "bot");
                }
            }
        }
        if let Some(list) = &c.reviewers {
            task.put("reviewers", Value::Array(list.iter().map(Actor::to_value).collect()));
            if list.is_empty() && !input.has("reviewRule") {
                task.drop_field("reviewRule");
            }
            if c.review.is_none() && next_kind != "epic" {
                let bot = list.iter().any(|r| r.kind == "bot");
                let person = list.iter().any(|r| r.kind == "person");
                let mode = if list.is_empty() {
                    "auto"
                } else if bot && !person {
                    "bot"
                } else {
                    "person"
                };
                task.put("review", mode);
            }
        } else if (c.review.is_some() || input.has("orchestratorBotId") || c.orchestrator.is_some()) && next_kind != "epic" {
            // Recompute derived reviewers when legacy review/orchestrator changed without explicit reviewers.
            let epic = self.ancestor_epic(task);
            let project = self
                .project(links.text("projectId").or(task.text("projectId")).or(None).filter(|_| !links.at("projectId").is_null() || task.truthy("projectId")));
            task.drop_field("reviewers");
            let mut probe = task.clone();
            probe.drop_field("reviewerBotId");
            let derived = {
                let is_bot = |id: &str| self.is_bot(id);
                task_reviewers(Some(&probe), &TaskContext { epic: epic.as_ref(), project: project.as_ref(), is_bot: Some(&is_bot) })
            };
            if !derived.is_empty() {
                task.put("reviewers", Value::Array(derived.iter().map(Actor::to_value).collect()));
            }
        }
        if input.has("reviewRule") {
            let rule = input.at("reviewRule");
            if rule.is_null() { task.drop_field("reviewRule") } else { task.put("reviewRule", rule.clone()) }
        }
        if created_by == "person" || created_by == "owner" {
            task.drop_field("externalHops");
            task.drop_field("externalLineage");
        } else if input.at("externalLineage").is_object() {
            task.put("externalLineage", input.at("externalLineage").clone());
        }
        self.tie(task, &links, by);
        self.sync_back_to_project_todo(task);
        // A change of pipeline (an Epic's binding, or a task entering or leaving one) goes through the engine.
        if let Some(pipeline) = c.pipeline
            && pipeline != task.at("pipelineId")
        {
            self.set_task_pipeline(task, (!pipeline.is_null()).then_some(pipeline), by)?;
        }
        let status = input.at("status");
        if crate::cx::truthy(status) && status != task.at("status") {
            let moved = self.move_task(task, status.as_str().unwrap_or_default(), &MoveOpts { by: Some(by.clone()), ..Default::default() })?;
            self.settle(moved);
        } else if task.text("status") == Some("review")
            && (input.has("orchestratorBotId") || c.orchestrator.is_some() || c.reviewers.is_some() || c.review.is_some())
        {
            let keep: Vec<String> =
                task.list("reviewers").iter().filter(|r| r.text("kind") == Some("external")).filter_map(|r| r.text("id").map(str::to_owned)).collect();
            self.cancel_external_reviews(task, Some(&keep));
            let next_reviewer = self.refresh_review_assignment(task);
            if let Some(next) = next_reviewer.as_ref().filter(|next| Some(next.as_str()) != prev_reviewer.as_deref()) {
                task.put("reviewerBotId", next.clone());
                let note = format!("Assigned review to {}.", self.bot_name(next).unwrap_or_else(|| "a bot".into()));
                self.record_history(task, "review", "review", by, &note, Some(c.now));
                let reply = task.text("result").unwrap_or_default().to_owned();
                self.notify_creator(task, false, false, &reply);
                self.dispatch_external_reviews(task);
                return Ok(id);
            }
            if next_reviewer.is_none() && prev_reviewer.is_some() {
                task.drop_field("reviewerBotId");
                self.clear_pending_reviews(&id);
            }
            self.dispatch_external_reviews(task);
            return Ok(id);
        }
        if let Some(before) = before_edit {
            let recorded = self.deliver_field_update(task, &before, by);
            self.after_update(&id, recorded);
        }
        Ok(id)
    }

    fn save_new(&mut self, c: &Checked, by: &Value, commit_new: Option<&mut Commit>) -> Result<String> {
        let input = c.input;
        let created_by = c.created_by;
        let status = input.at("status");
        let status = crate::cx::truthy(status).then_some(status);
        if status.is_some_and(|s| !matches!(s.as_str(), Some("later" | "ready"))) {
            return Err(Error::new("A new task starts in Later or Ready."));
        }
        let epic_kind = c.kind.and_then(Value::as_str) == Some("epic");
        let effective_assignee: Option<Actor> = if epic_kind {
            None
        } else if let Some(checked) = &c.assignee {
            checked.clone()
        } else {
            let id = input.at("botId");
            if crate::cx::truthy(id) { id.as_str().map(|id| Actor::new("bot", id)) } else { None }
        };
        if let Some(assignee) = effective_assignee.as_ref().filter(|a| a.kind == "external")
            && c.reviewers.as_ref().is_some_and(|list| list.iter().any(|r| r.kind == "external" && r.id == assignee.id))
        {
            return Err(Error::new("An external agent cannot review a task it is assigned to."));
        }
        let effective_bot = effective_assignee.as_ref().filter(|a| a.kind == "bot").map(|a| a.id.clone());
        let bot_created = self.is_bot_creator(by);
        // Inherit project and orchestrator from parent/ancestor Epic when not explicitly provided.
        let parent_task = if crate::cx::truthy(input.at("parentId")) { Some(self.get(input.at("parentId"))?) } else { None };
        let parent_epic =
            parent_task.as_ref().and_then(|parent| if parent.text("kind") == Some("epic") { Some(parent.clone()) } else { self.ancestor_epic(parent) });
        let mut resolved_project: Option<Value> = input.has("projectId").then(|| input.at("projectId").clone());
        if resolved_project.is_none()
            && let Some(parent) = parent_task.as_ref().filter(|p| p.truthy("projectId"))
            && let Some(project) = self.project(parent.text("projectId"))
        {
            let check = effective_bot.clone().or_else(|| bot_created.then(|| created_by.to_owned())).and_then(|id| self.st.bot(&id).cloned());
            if check.as_ref().is_none_or(|bot| rules::can_use_project(self.st, bot, &project)) {
                resolved_project = Some(project.at("id").clone());
            }
        }
        let orch_bot = input.at("orchestratorBotId");
        let inherited_orch: Option<Actor> = if let Some(checked) = &c.orchestrator {
            checked.clone()
        } else if input.has("orchestratorBotId") {
            orch_bot.as_str().filter(|id| !id.is_empty()).map(|id| Actor::new("bot", id))
        } else if !epic_kind {
            task_orchestrator(parent_epic.as_ref())
        } else {
            None
        };
        let inherited_orchestrator = inherited_orch.as_ref().filter(|a| a.kind == "bot").map(|a| a.id.clone());
        let given_review = c.review.filter(|r| crate::cx::truthy(r)).and_then(Value::as_str);
        let effective_review: String = match c.review.and_then(Value::as_str) {
            Some(review) => review.to_owned(),
            None => match &c.reviewers {
                Some(list) if list.is_empty() => "auto".into(),
                Some(list) if list.iter().all(|r| r.kind == "bot") => "bot".into(),
                Some(_) => "person".into(),
                None if inherited_orchestrator.is_some() => "bot".into(),
                None if bot_created => "creator".into(),
                None => "person".into(),
            },
        };
        let mut ties = c.ties();
        ties.project = resolved_project.as_ref();
        let links = self.links(None, effective_bot.as_deref(), ties)?;
        let project_ref =
            if !links.at("projectId").is_null() { Some(links.at("projectId").clone()) } else { resolved_project.clone().filter(crate::cx::truthy) };
        let resolved_proj_doc = project_ref.as_ref().and_then(|id| self.st.docs(Docs::Projects).iter().find(|p| p.at("id") == id).cloned());
        let by_person = created_by == "person" || created_by == "owner" || created_by.starts_with("m_");
        let created_by_person = by_person.then(|| if created_by == "person" { "owner".to_owned() } else { created_by.to_owned() });
        let mut task = Map::new();
        task.insert("id".into(), uuid().into());
        if epic_kind {
            task.insert("kind".into(), "epic".into());
        }
        task.insert("title".into(), text_field(input.at("title"), 160, "task title")?.into());
        task.insert("body".into(), body(input.at("body"))?.into());
        task.insert("botId".into(), effective_bot.clone().map_or(Value::Null, Value::from));
        if let Some(assignee) = &effective_assignee {
            task.insert("assignee".into(), assignee.to_value());
        }
        task.insert("priority".into(), c.priority.into());
        task.insert("status".into(), status.cloned().unwrap_or_else(|| "later".into()));
        task.insert("createdBy".into(), created_by.into());
        if let Some(person) = created_by_person {
            task.insert("createdByPerson".into(), if c.proposal { "owner".into() } else { person.into() });
        }
        if c.proposal {
            task.insert("teamProposal".into(), true.into());
        }
        if crate::cx::truthy(input.at("createdChatId")) {
            task.insert("createdChatId".into(), input.at("createdChatId").clone());
        }
        if let Some(orch) = &inherited_orch {
            task.insert("orchestrator".into(), orch.to_value());
        }
        if let Some(id) = &inherited_orchestrator {
            task.insert("orchestratorBotId".into(), id.clone().into());
        }
        if bot_created || given_review.is_some() || inherited_orchestrator.is_some() || c.reviewers.is_some() {
            task.insert("review".into(), effective_review.into());
        }
        if crate::cx::truthy(input.at("reviewRule")) {
            task.insert("reviewRule".into(), input.at("reviewRule").clone());
        }
        if let Some(Some(date)) = &c.target_date {
            task.insert("targetDate".into(), date.clone().into());
        }
        if let Some(files) = c.attachments.as_ref().filter(|files| !files.is_empty()) {
            task.insert("attachments".into(), Value::Array(files.clone()));
        }
        if let Some(Some(verifier)) = &c.verifier {
            task.insert("verifier".into(), verifier.to_value());
        }
        if !epic_kind && let Some(Some(model)) = &c.model {
            task.insert("model".into(), model.clone());
        }
        if !epic_kind && c.model.as_ref().is_some_and(Option::is_some) && c.owner_model {
            task.insert("ownerModel".into(), true.into());
        }
        if !epic_kind && c.work_type.is_some_and(crate::cx::truthy) {
            task.insert("workType".into(), c.work_type.cloned().unwrap_or_default());
        }
        if !epic_kind && let Some(Value::Bool(bypass)) = c.ship {
            task.insert("shipBypassRules".into(), (*bypass).into());
        }
        if let Some(Some(policy)) = &c.policy {
            task.insert("routerPolicy".into(), policy.clone());
        }
        if epic_kind && c.pipeline.is_some_and(crate::cx::truthy) {
            task.insert("pipelineId".into(), c.pipeline.cloned().unwrap_or_default());
        }
        if input.at("externalLineage").is_object() {
            task.insert("externalLineage".into(), input.at("externalLineage").clone());
        }
        task.insert("createdAt".into(), c.now.into());
        task.insert("updatedAt".into(), c.now.into());
        let mut task = Value::Object(task);
        if !epic_kind {
            if let Some(list) = &c.reviewers {
                task.put("reviewers", Value::Array(list.iter().map(Actor::to_value).collect()));
            } else {
                let is_bot = |id: &str| self.is_bot(id);
                let derived =
                    task_reviewers(Some(&task), &TaskContext { epic: parent_epic.as_ref(), project: resolved_proj_doc.as_ref(), is_bot: Some(&is_bot) });
                if !derived.is_empty() {
                    task.put("reviewers", Value::Array(derived.iter().map(Actor::to_value).collect()));
                }
            }
        }
        self.tie(&mut task, &links, by);
        self.st.docs_mut(Docs::Tasks).insert(0, task.clone());
        // A task under a project or an Epic bound to a pipeline joins it at its first stage ("task-pipelines-v1").
        // An explicit `pipelineId` (null for none) wins over the binding.
        if !epic_kind {
            self.adopt(&mut task, c.pipeline);
        }
        if task.text("pipelineId") == Some(SOFTWARE_AUTONOMOUS_PIPELINE_ID) && c.reviewers.is_none() && c.review.is_none() && inherited_orch.is_none() {
            let coordinator =
                resolved_proj_doc.as_ref().and_then(|p| p.at("coordinator").text("botId")).and_then(|id| self.st.bot(id)).map(|bot| bot.id.clone());
            if let (Some(coordinator), Some(project)) = (coordinator, resolved_proj_doc.as_ref())
                && self.st.bot(&coordinator).is_some_and(|bot| rules::can_use_project(self.st, bot, project))
            {
                task.put("reviewers", json!([{"kind": "bot", "id": coordinator}]));
                task.put("review", "bot");
            }
        }
        self.put(&task);
        let id = id_of(&task).to_owned();
        // An Inbox assignment commits its backlink with this new task before any event or dispatch.
        if let Some(commit) = commit_new
            && let Err(error) = commit(self.st, &id)
        {
            self.st.docs_mut(Docs::Tasks).retain(|t| id_of(t) != id);
            return Err(error);
        }
        let task_status = task.at("status").clone();
        self.tell("task.created", json!({"task": task.clone(), "from": null, "to": task_status}));
        // A Ready task in a pipeline runs its first stage's entry action (a run waits for the dispatcher).
        if task.text("status") == Some("ready")
            && let Some(stage) = self.stage_of_task(&task)
            && self.owns(&task)
        {
            self.activate(&mut task, &stage, by);
            self.put(&task);
        }
        Ok(id)
    }
}

/// The values `save` is given beside its input are named in [`Checked`]. What `save` checked about its arguments before it changed anything, in the order JavaScript checks them.
pub(crate) struct Checked<'a> {
    pub input: &'a Value,
    pub created_by: &'a str,
    pub proposal: bool,
    pub now: i64,
    pub assignee: Option<Option<Actor>>,
    pub orchestrator: Option<Option<Actor>>,
    pub reviewers: Option<Vec<Actor>>,
    pub target_date: Option<Option<String>>,
    pub priority: &'a str,
    pub review: Option<&'a Value>,
    pub kind: Option<&'a Value>,
    pub ship: Option<&'a Value>,
    pub attachments: Option<Vec<Value>>,
    pub verifier: Option<Option<Actor>>,
    /// `Some(None)` is a model taken away.
    pub model: Option<Option<Value>>,
    pub owner_model: bool,
    pub work_type: Option<&'a Value>,
    pub policy: Option<Option<Value>>,
    pub pipeline: Option<&'a Value>,
}

impl<'a> Checked<'a> {
    pub(crate) fn read(cx: &Cx, input: &'a Value, created_by: &'a str, proposal: bool, confirmed: Option<bool>) -> Result<Self> {
        let has = |key: &str| input.has(key);
        let field = |key: &str| input.at(key);
        if has("botId") && !field("botId").is_null() && !field("botId").as_str().is_some_and(|id| cx.is_bot(id)) {
            return Err(Error::new("Unknown bot"));
        }
        if has("orchestratorBotId") && !field("orchestratorBotId").is_null() && !field("orchestratorBotId").as_str().is_some_and(|id| cx.is_bot(id)) {
            return Err(Error::new("Unknown bot"));
        }
        let assignee = if has("assignee") { Some(cx.check_actor(field("assignee"), "assignee")?) } else { None };
        let orchestrator = if has("orchestrator") { Some(cx.check_actor(field("orchestrator"), "orchestrator")?) } else { None };
        let reviewers = if has("reviewers") {
            let list = normalize_actor_list(Some(field("reviewers")), true, 20, "reviewers")?.unwrap_or_default();
            let mut out = Vec::new();
            for actor in list {
                if let Some(actor) = cx.check_actor(&actor.to_value(), "reviewer")? {
                    out.push(actor);
                }
            }
            Some(out)
        } else {
            None
        };
        let rule = field("reviewRule");
        if has("reviewRule") && !rule.is_null() && !rule.as_str().is_some_and(|r| REVIEW_RULES.contains(&r)) {
            return Err(Error::new("Use all or any for reviewRule."));
        }
        let target_date = target_date_field(has("targetDate").then(|| field("targetDate")))?;
        let priority = if has("priority") { field("priority").as_str().filter(|p| PRIORITIES.contains(p)) } else { Some("normal") };
        let Some(priority) = priority else { return Err(Error::new("Use low, normal, high or urgent.")) };
        let review = has("review").then(|| field("review"));
        if review.is_some_and(|r| !r.as_str().is_some_and(|r| REVIEW_MODES.contains(&r))) {
            return Err(Error::new("Use person, creator, bot or auto for review."));
        }
        let kind = has("kind").then(|| field("kind"));
        if kind.is_some_and(|k| !k.as_str().is_some_and(|k| KINDS.contains(&k))) {
            return Err(Error::new("Use task or epic for kind."));
        }
        let ship = has("shipBypassRules").then(|| field("shipBypassRules"));
        if ship.is_some_and(|s| !s.is_null() && !s.is_boolean()) {
            return Err(Error::new("Use true, false, or null for shipBypassRules."));
        }
        let attachments = if has("attachments") { Some(bk_talk::canvas::validate_attachments(field("attachments"))?) } else { None };
        let verifier = if has("verifier") { Some(cx.check_actor(field("verifier"), "verifier")?) } else { None };
        let model = if has("model") { Some(if field("model").is_null() { None } else { Some(task_model_field(field("model"))?) }) } else { None };
        let owner_model =
            model.as_ref().is_some_and(Option::is_some) && (confirmed == Some(true) || (confirmed.is_none() && !proposal && created_by == "person"));
        let work_type = has("workType").then(|| field("workType"));
        if let Some(work_type) = work_type {
            work_type_field(work_type)?;
        }
        let policy = if has("routerPolicy") { Some(policy_field(field("routerPolicy"))) } else { None };
        let pipeline = has("pipelineId").then(|| field("pipelineId"));
        if let Some(id) = pipeline.filter(|p| !p.is_null()) {
            cx.get_pipeline(id)?;
        }
        Ok(Self {
            input,
            created_by,
            proposal,
            now: now_ms(),
            assignee,
            orchestrator,
            reviewers,
            target_date,
            priority,
            review,
            kind,
            ship,
            attachments,
            verifier,
            model,
            owner_model,
            work_type,
            policy,
            pipeline,
        })
    }

    pub(crate) fn ties(&self) -> Ties<'a> {
        let input = self.input;
        Ties {
            project: input.has("projectId").then(|| input.at("projectId")),
            parent: input.has("parentId").then(|| input.at("parentId")),
            depends: input.has("dependsOn").then(|| input.at("dependsOn")),
        }
    }
}

fn join(list: &[Value]) -> String {
    list.iter().map(|v| if v.is_null() { String::new() } else { js::string(v) }).collect::<Vec<_>>().join(",")
}

trait ListOf {
    fn list_of(&self, key: &str) -> &[Value];
}
impl ListOf for Map {
    fn list_of(&self, key: &str) -> &[Value] {
        self.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
    }
}

/// `workTypeField` of orchestration: a short identifier, or nothing.
pub(crate) fn work_type_field(value: &Value) -> Result<()> {
    let ok = value.as_str().is_some_and(|text| {
        (1..=160).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b':' | b'@' | b'+' | b'~' | b'-'))
    });
    if ok { Ok(()) } else { Err(Error::new("Orchestration rule: use a short identifier for the work type.")) }
}

/// `policyField` of the router: `{ level, job, depth }`, or nothing when it isn't one.
pub(crate) fn policy_field(value: &Value) -> Option<Value> {
    if !value.is_object() || !matches!(value.text("level"), Some("lite" | "balanced" | "ultra")) {
        return None;
    }
    let job = value.text("job").filter(|job| !job.is_empty() && js::len(job) <= 80)?;
    let depth = value.whole("depth").filter(|d| *d >= 0).map_or(0, |d| d.min(8));
    Some(json!({"level": value.at("level"), "job": job, "depth": depth}))
}

//! The people on a task: its assignee, reviewers and orchestrator, and who may act on it.
//!
//! Follows mobile/link-host/task-roles.mjs ("task-roles-v1", "task-interject-v1").

use bk_base::{Error, Result, Value, js};

use crate::dynamic::{D, string_of};

/// Capability for task roles.
pub const TASK_ROLES_CAPABILITY: &str = "task-roles-v1";
/// Capability for interjecting in a task.
pub const TASK_INTERJECT_CAPABILITY: &str = "task-interject-v1";
/// Kinds of task update.
pub const TASK_UPDATE_KINDS: [&str; 10] =
    ["update", "correction", "details", "priority", "title", "attachments", "target_date", "reviewers", "gate", "send_back"];
/// Longest task update, in UTF-16 units.
pub const MAX_TASK_UPDATE_CHARS: usize = 4000;
/// Kinds of actor.
pub const ACTOR_KINDS: [&str; 3] = ["bot", "person", "external"];
/// Review rules.
pub const REVIEW_RULES: [&str; 2] = ["all", "any"];

/// Who or what does a part of a task: a bot, a person ("owner" or a member's id), or an external agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Actor {
    /// "bot", "person" or "external".
    pub kind: &'static str,
    /// Id of the actor.
    pub id: String,
}

impl Actor {
    /// Makes an actor of a kind.
    pub fn new(kind: &'static str, id: impl Into<String>) -> Self {
        Self { kind, id: id.into() }
    }

    /// As the app keeps it: `{ kind, id }`.
    pub fn to_value(&self) -> Value {
        bk_base::json!({ "kind": self.kind, "id": self.id })
    }
}

/// What a few of the functions need to know besides the task: its Epic, its project, and whether an id is a bot.
#[derive(Clone, Copy, Default)]
pub struct TaskContext<'a> {
    /// The epic, if there is one.
    pub epic: Option<&'a Value>,
    /// The project, if there is one.
    pub project: Option<&'a Value>,
    /// Tells whether an id is a bot.
    pub is_bot: Option<&'a dyn Fn(&str) -> bool>,
}

/// Reads an actor (`{ kind, id }`), or nothing for an empty or wrong one. With `strict`, a wrong one is refused.
pub fn normalize_actor(value: Option<&Value>, strict: bool, label: &str) -> Result<Option<Actor>> {
    let value = D(value);
    if value.nullish() || value.is_str("") {
        return Ok(None);
    }
    if value.obj().is_none() {
        if strict {
            return Err(Error::new(format!("Invalid {label}: expected {{ kind, id }}.")));
        }
        return Ok(None);
    }
    let kind = ACTOR_KINDS.iter().copied().find(|kind| value.g("kind").is_str(kind));
    let id = value.g("id").str().map_or("", js::trim);
    match kind {
        Some(kind) if !id.is_empty() && js::len(id) <= 200 && !id.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') => {
            Ok(Some(Actor { kind, id: if kind == "person" && (id == "person" || id == "me") { "owner".to_owned() } else { id.to_owned() } }))
        }
        _ if strict => Err(Error::new(format!("Invalid {label}: expected kind (\"bot\", \"person\", or \"external\") and non-empty id."))),
        _ => Ok(None),
    }
}

fn lenient(value: D) -> Option<Actor> {
    normalize_actor(value.0, false, "actor").ok().flatten()
}

/// The stable map key of an actor (the keys of `reviewDecisions`).
pub fn actor_key(actor: Option<&Value>) -> String {
    lenient(D(actor)).map(|actor| format!("{}:{}", actor.kind, actor.id)).unwrap_or_default()
}

fn key_of(actor: &Actor) -> String {
    format!("{}:{}", actor.kind, actor.id)
}

/// Whether two actors are the same one; two empty ones are.
pub fn same_actor(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (lenient(D(a)), lenient(D(b))) {
        (Some(a), Some(b)) => a == b,
        (None, None) => true,
        _ => false,
    }
}

/// A list of actors without repeats, in order. `None` when there is no list at all.
pub fn normalize_actor_list(list: Option<&Value>, strict: bool, max: usize, label: &str) -> Result<Option<Vec<Actor>>> {
    let list = D(list);
    if !list.defined() {
        return Ok(None);
    }
    if list.0 == Some(&Value::Null) {
        return Ok(Some(Vec::new()));
    }
    let Some(items) = list.arr() else {
        if strict {
            return Err(Error::new(format!("Invalid {label}: expected a list of actors.")));
        }
        return Ok(Some(Vec::new()));
    };
    let mut out: Vec<Actor> = Vec::new();
    for item in items {
        let Some(actor) = normalize_actor(Some(item), strict, label)? else {
            continue;
        };
        if out.contains(&actor) {
            continue;
        }
        out.push(actor);
        if out.len() >= max {
            break;
        }
    }
    Ok(Some(out))
}

fn is_person_id(value: D) -> bool {
    value.str().is_some_and(|id| !js::trim(id).is_empty() && (id == "owner" || id == "person" || id.starts_with("m_")))
}

/// The person a task, Epic or project defaults to when no person is picked: whoever set it up, else the owner.
pub fn default_person_id(task: Option<&Value>, epic: Option<&Value>, project: Option<&Value>) -> String {
    let (task, epic, project) = (D(task), D(epic), D(project));
    for candidate in [task.g("createdByPerson"), task.g("createdBy"), epic.g("createdByPerson"), epic.g("createdBy"), project.g("createdBy")] {
        if is_person_id(candidate) {
            return if candidate.is_str("person") { "owner".to_owned() } else { string_of(candidate) };
        }
    }
    "owner".to_owned()
}

/// The assignee of a task, from `assignee` or else the legacy `botId`.
pub fn task_assignee(task: Option<&Value>) -> Option<Actor> {
    let task = D(task);
    if !task.truthy() || task.g("kind").is_str("epic") {
        return None;
    }
    lenient(task.g("assignee")).or_else(|| task.g("botId").str().filter(|id| !id.is_empty()).map(|id| Actor::new("bot", id)))
}

/// The orchestrator of a task, from `orchestrator` or else the legacy `orchestratorBotId`.
pub fn task_orchestrator(task: Option<&Value>) -> Option<Actor> {
    let task = D(task);
    if !task.truthy() {
        return None;
    }
    lenient(task.g("orchestrator")).or_else(|| task.g("orchestratorBotId").str().filter(|id| !id.is_empty()).map(|id| Actor::new("bot", id)))
}

/// The reviewers of a task: `reviewers` as saved, else what its legacy fields say. None when review is automatic and nobody is named.
pub fn task_reviewers(task: Option<&Value>, context: &TaskContext) -> Vec<Actor> {
    let task_d = D(task);
    if !task_d.truthy() {
        return Vec::new();
    }
    if task_d.g("reviewers").arr().is_some() {
        return normalize_actor_list(task_d.g("reviewers").0, false, 20, "reviewers").ok().flatten().unwrap_or_default();
    }
    let review = task_d.g("review");
    if review.is_str("auto") {
        return Vec::new();
    }
    if let Some(id) = task_d.g("reviewerBotId").str().filter(|id| !id.is_empty()) {
        return vec![Actor::new("bot", id)];
    }
    if review.is_str("bot") {
        let orchestrator = task_orchestrator(task).or_else(|| context.epic.and_then(|epic| task_orchestrator(Some(epic))));
        if let Some(orchestrator) = orchestrator {
            return vec![orchestrator];
        }
    }
    if review.is_str("creator") {
        let creator = task_d.g("createdBy");
        if creator.truthy() && !creator.is_str("person") && !creator.is_str("owner") {
            let id = string_of(creator);
            if context.is_bot.is_none_or(|is_bot| is_bot(&id)) {
                return vec![Actor::new("bot", id)];
            }
        }
    }
    if review.is_str("person") || !review.truthy() {
        return vec![Actor::new("person", default_person_id(task, context.epic, context.project))];
    }
    Vec::new()
}

/// The review rule of a task: "all" (the default) or "any".
pub fn task_review_rule(task: Option<&Value>) -> &'static str {
    if D(task).g("reviewRule").is_str("any") { "any" } else { "all" }
}

/// Where the review of a task stands.
#[derive(Clone, Debug, PartialEq)]
pub struct ReviewState {
    /// "approved", "changes_requested" or "pending".
    pub outcome: &'static str,
    /// The review rule.
    pub rule: &'static str,
    /// People who must review.
    pub reviewers: Vec<Actor>,
    /// Reviewers who approved.
    pub approved: Vec<Actor>,
    /// Reviewers who rejected.
    pub rejected: Vec<Actor>,
    /// Reviewers who have not answered.
    pub pending: Vec<Actor>,
}

/// The current review decisions against the reviewers and the review rule.
pub fn evaluate_review_state(task: Option<&Value>, context: &TaskContext) -> ReviewState {
    let reviewers = task_reviewers(task, context);
    let rule = task_review_rule(task);
    let decisions = D(task).g("reviewDecisions");
    let (mut approved, mut rejected, mut pending) = (Vec::new(), Vec::new(), Vec::new());
    for reviewer in &reviewers {
        let decision = decisions.obj().map_or(D::undefined(), |decisions| D(decisions.get(&key_of(reviewer)))).g("decision");
        if decision.is_str("approved") {
            approved.push(reviewer.clone());
        } else if decision.is_str("changes_requested") {
            rejected.push(reviewer.clone());
        } else {
            pending.push(reviewer.clone());
        }
    }
    let outcome = if !rejected.is_empty() {
        "changes_requested"
    } else if reviewers.is_empty() || (rule == "any" && !approved.is_empty()) || (rule == "all" && approved.len() == reviewers.len()) {
        "approved"
    } else {
        "pending"
    };
    ReviewState { outcome, rule, reviewers, approved, rejected, pending }
}

/// Whether the person is assigned to the task.
pub fn is_assigned_to_person(task: Option<&Value>, person: Option<&str>) -> bool {
    let Some(person) = person.filter(|person| !person.is_empty()) else {
        return false;
    };
    if !D(task).truthy() || D(task).g("kind").is_str("epic") {
        return false;
    }
    task_assignee(task).is_some_and(|assignee| assignee.kind == "person" && assignee.id == person)
}

/// Whether the person is a reviewer of the task.
pub fn is_reviewer_person(task: Option<&Value>, person: Option<&str>, context: &TaskContext) -> bool {
    let Some(person) = person.filter(|person| !person.is_empty()) else {
        return false;
    };
    D(task).truthy() && task_reviewers(task, context).iter().any(|actor| actor.kind == "person" && actor.id == person)
}

/// Whether the person is the orchestrator of the task.
pub fn is_orchestrator_person(task: Option<&Value>, person: Option<&str>) -> bool {
    let Some(person) = person.filter(|person| !person.is_empty()) else {
        return false;
    };
    D(task).truthy() && task_orchestrator(task).is_some_and(|actor| actor.kind == "person" && actor.id == person)
}

fn waiting_on_person(task: D, person: &str) -> bool {
    task.g("gate").g("waitingOn").list().iter().any(|actor| D::of(actor).g("kind").is_str("person") && D::of(actor).g("id").is_str(person))
}

/// Whether a team member has a direct part in a task: its creator, assignee, reviewer or orchestrator, or one a gate waits on.
pub fn member_can_access_task(task: Option<&Value>, member: Option<&str>, context: &TaskContext) -> bool {
    let Some(member) = member.filter(|member| !member.is_empty()) else {
        return false;
    };
    if !D(task).truthy() || member == "owner" {
        return member == "owner";
    }
    let task_d = D(task);
    (!task_d.g("teamProposal").truthy() && task_d.g("createdBy").is_str(member))
        || task_d.g("createdByPerson").is_str(member)
        || is_assigned_to_person(task, Some(member))
        || is_reviewer_person(task, Some(member), context)
        || is_orchestrator_person(task, Some(member))
        // A task pipeline's gate that waits on this member ("task-pipelines-v1").
        || waiting_on_person(task_d, member)
}

/// Whether a team member may interject on a task: the owner, its creator, orchestrator or a reviewer.
pub fn member_can_interject_task(task: Option<&Value>, member: Option<&str>, context: &TaskContext) -> bool {
    let (Some(member), true) = (member.filter(|member| !member.is_empty()), D(task).truthy()) else {
        return false;
    };
    let task_d = D(task);
    if member == "owner" {
        return true;
    }
    if (!task_d.g("teamProposal").truthy() && task_d.g("createdBy").is_str(member)) || task_d.g("createdByPerson").is_str(member) {
        return true;
    }
    if is_orchestrator_person(task, Some(member)) {
        return true;
    }
    if let Some(epic) = context.epic {
        let epic_d = D::of(epic);
        if epic.is_object()
            && (epic_d.g("createdBy").is_str(member) || epic_d.g("createdByPerson").is_str(member) || is_orchestrator_person(Some(epic), Some(member)))
        {
            return true;
        }
    }
    if is_reviewer_person(task, Some(member), context) {
        return true;
    }
    task_d.g("reviewers").list().iter().any(|reviewer| D::of(reviewer).g("kind").is_str("person") && D::of(reviewer).g("id").is_str(member))
}

/// Whether a task needs this person now: it is blocked and they are on it, it waits for their review, or it is assigned to them.
pub fn task_needs_specific_person(task: Option<&Value>, person: &str, context: &TaskContext) -> bool {
    let task_d = D(task);
    if !task_d.truthy() || task_d.g("kind").is_str("epic") || task_d.g("status").is_str("archived") || task_d.g("status").is_str("done") {
        return false;
    }
    if task_d.g("status").is_str("blocked") {
        return person == "owner" || member_can_access_task(task, Some(person), context);
    }
    if task_d.g("status").is_str("review") {
        // A task pipeline's gate names whom it waits on: an approval, a review, a Bring in.
        if task_d.g("gate").g("waitingOn").arr().is_some() {
            if !waiting_on_person(task_d, person) {
                return false;
            }
            let reviewers = task_d.g("gate").g("kind").str().is_some_and(|kind| kind.starts_with("reviewers"));
            return !reviewers || !task_d.g("reviewDecisions").g(&format!("person:{person}")).truthy();
        }
        let state = evaluate_review_state(task, context);
        if state.pending.iter().any(|actor| actor.kind == "person" && actor.id == person) {
            return true;
        }
        // Legacy compatibility: a review with no bot reviewer and no explicit reviewers needs the owner.
        return person == "owner" && !task_d.g("reviewerBotId").truthy() && state.reviewers.is_empty() && !task_d.g("review").is_str("auto");
    }
    is_assigned_to_person(task, Some(person)) && (task_d.g("status").is_str("ready") || task_d.g("status").is_str("working"))
}

/// A short key to show for a task ("T-4A2F", or "E-9B1C" for an Epic), from its id.
pub fn task_short_key(task: Option<&Value>) -> String {
    let task = D(task);
    let prefix = if task.g("kind").is_str("epic") { "E" } else { "T" };
    let id = if task.g("id").nullish() { String::new() } else { string_of(task.g("id")) };
    let clean: String = id.chars().filter(char::is_ascii_alphanumeric).take(4).collect::<String>().to_uppercase();
    format!("{prefix}-{}", if clean.is_empty() { "0000" } else { &clean })
}

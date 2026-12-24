//! What the Task Board, Pipelines and Workflows need of outside agents: who an agent is, whether it may
//! work through a bot now, how deep a chain of handoffs may go, how a request is worded and how a
//! reviewer's answer is read. Follows `external-work.mjs`.
//!
//! The functions here take what they read as arguments and keep nothing, so the same inputs always
//! give the same answer. [`crate::delivery::Delivery`] puts them behind the traits of the other crates.

use std::sync::LazyLock;

use bk_base::{Json, Value, js, json};
use bk_core::rules;
use bk_state::State;
use bk_team::task_roles::task_assignee;
use regex::Regex;

use crate::{
    fault::Done,
    policy::{Decision, Policy, decide},
    principals::Principals,
};

pub const MAX_EXTERNAL_HOPS: i64 = 8;
pub const MAX_EXTERNAL_PROMPT_BYTES: usize = 60_000;
pub const MAX_EXTERNAL_ATTACHMENTS: usize = 8;
pub const MAX_EXTERNAL_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;

const EXTERNAL_PREFIX: &str = "external:";
const TERMINAL_STATES: [&str; 4] = ["completed", "declined", "failed", "cancelled"];
const REFUSED_CODES: [&str; 3] = ["FORBIDDEN", "NOT_FOUND", "INVALID_STATE"];

/// The media type of a file by its extension (lower case, with the dot).
const MEDIA_TYPES: [(&str, &str); 12] = [
    (".txt", "text/plain"),
    (".md", "text/markdown"),
    (".json", "application/json"),
    (".csv", "text/csv"),
    (".html", "text/html"),
    (".xml", "application/xml"),
    (".pdf", "application/pdf"),
    (".png", "image/png"),
    (".jpg", "image/jpeg"),
    (".jpeg", "image/jpeg"),
    (".webp", "image/webp"),
    (".gif", "image/gif"),
];

/// Whether an error is one of the three an Inbox answers with when a request can no longer go on.
pub fn is_refusal(fault: &crate::fault::Fault) -> bool {
    fault.is_inbox(&REFUSED_CODES)
}

pub fn is_terminal(state: &str) -> bool {
    TERMINAL_STATES.contains(&state)
}

/// `{ kind: "external", id }` with an id that is not blank.
pub fn is_external_actor(actor: &Value) -> bool {
    actor.is_object() && actor.text("kind") == Some("external") && actor.text("id").is_some_and(|id| !js::trim(id).is_empty())
}

pub fn external_by_ref(principal: &str) -> String {
    format!("{EXTERNAL_PREFIX}{principal}")
}

/// The principal id of `{ kind: "external", id }` or `"external:<id>"`.
pub fn parse_external_by_ref(by: &Value) -> Option<String> {
    if is_external_actor(by) {
        return by.text("id").map(|id| js::trim(id).to_owned());
    }
    let text = by.as_str()?;
    let rest = text.strip_prefix(EXTERNAL_PREFIX)?;
    Some(js::trim(rest).to_owned()).filter(|id| !id.is_empty())
}

/// What a lookup of agents answers with: the principals' records, read now.
pub struct Agents<'a> {
    pub principals: &'a Principals,
}

impl Agents<'_> {
    fn record(&self, id: &str) -> Done<Option<Value>> {
        let id = js::trim(id);
        if id.is_empty() {
            return Ok(None);
        }
        self.principals.principal(id)
    }

    fn active(&self) -> Done<Vec<Value>> {
        Ok(self.principals.list_principals()?.into_iter().filter(|record| record.text("status") == Some("active")).collect())
    }

    /// The agent's name.
    pub fn name(&self, id: &str) -> Done<Option<String>> {
        Ok(self.record(id)?.and_then(|record| record.at("profile").text("name").map(str::to_owned)))
    }

    /// The bounded mark that says a message is the agent's.
    pub fn attribution(&self, id: &str) -> Done<Option<Value>> {
        let id = js::trim(id);
        if id.is_empty() { Ok(None) } else { self.principals.message_from(id, None) }
    }

    /// Resolves an actor, `"external:<id>"`, `"agent_…"` or `"@Name"` to `{ kind: "external", id }`. Nothing when no agent
    /// matches. Fails on a name that two agents have and on an agent that was revoked.
    pub fn find(&self, reference: &Value, allow_name: bool) -> Result<Option<Value>, String> {
        let failed = |fault: crate::fault::Fault| fault.message().to_owned();
        if reference.is_null() || reference.as_str() == Some("") {
            return Ok(None);
        }
        if reference.is_object() {
            let id = match reference.text("id") {
                Some(id) if reference.text("kind") == Some("external") && !js::trim(id).is_empty() => js::trim(id).to_owned(),
                _ => return Ok(None),
            };
            let Some(record) = self.record(&id).map_err(failed)? else { return Err(format!("Unknown external agent: {id}")) };
            if record.text("status") != Some("active") {
                return Err("That external agent was revoked.".into());
            }
            return Ok(Some(json!({"kind": "external", "id": record.text("id").unwrap_or_default()})));
        }
        let Some(text) = reference.as_str() else { return Ok(None) };
        let trimmed = js::trim(text);
        if trimmed.is_empty() {
            return Ok(None);
        }
        if trimmed.to_lowercase().starts_with(EXTERNAL_PREFIX) {
            let raw = js::trim(js::slice(trimmed, EXTERNAL_PREFIX.len(), usize::MAX));
            if raw.is_empty() {
                return Err("Name an external agent after external:.".into());
            }
            return self.find(&json!({"kind": "external", "id": raw}), true);
        }
        if let Some(direct) = self.record(trimmed).map_err(failed)? {
            if direct.text("status") != Some("active") {
                return Err("That external agent was revoked.".into());
            }
            return Ok(Some(json!({"kind": "external", "id": direct.text("id").unwrap_or_default()})));
        }
        if !allow_name {
            return Ok(None);
        }
        let wanted = js::trim(trimmed.strip_prefix('@').unwrap_or(trimmed)).to_lowercase();
        if wanted.is_empty() {
            return Ok(None);
        }
        let matches: Vec<Value> =
            self.active().map_err(failed)?.into_iter().filter(|record| js::string(record.at("profile").at("name")).to_lowercase() == wanted).collect();
        match matches.as_slice() {
            [] => Ok(None),
            [one] => Ok(Some(json!({"kind": "external", "id": one.text("id").unwrap_or_default()}))),
            _ => Err(format!("Multiple external agents are named \"{trimmed}\". Use external:<principalId>.")),
        }
    }
}

/// Why a check said no, before it is an `Access`.
struct Refusal {
    code: String,
    reason: String,
}

impl Refusal {
    fn new(code: &str, reason: impl Into<String>) -> Self {
        Self { code: code.to_owned(), reason: reason.into() }
    }

    fn check(decision: Decision) -> Result<(), Self> {
        if decision.ok { Ok(()) } else { Err(Self::new(decision.code, decision.reason)) }
    }
}

impl From<Refusal> for Access {
    fn from(refusal: Refusal) -> Self {
        Self::Refused { code: refusal.code, reason: refusal.reason }
    }
}

/// What a bot may do for an agent: why not, or which bot and what the agent is.
pub enum Access {
    Granted { principal: Value, bot_id: String, bot_name: String, attribution: Option<Value> },
    Refused { code: String, reason: String },
}

impl Access {
    fn refused(code: &str, reason: impl Into<String>) -> Self {
        Self::Refused { code: code.to_owned(), reason: reason.into() }
    }

    /// `{ bot: { id, name }, principal, attribution }`, or the sentence that says why not.
    pub fn into_value(self) -> Result<Value, String> {
        match self {
            Self::Granted { principal, bot_id, bot_name, attribution } => {
                Ok(json!({"bot": {"id": bot_id, "name": bot_name}, "principal": principal, "attribution": attribution}))
            }
            Self::Refused { reason, .. } => Err(reason),
        }
    }
}

/// What a hop is for: a task or workflow the agent reads and writes.
pub struct Resource<'a> {
    pub kind: &'a str,
    pub id: &'a str,
    pub actions: &'a [&'a str],
}

/// Whether the agent may work through this bot right now: its standing, the grants for the bot's direction, for the resource and
/// for the project, and whether the bot may use the project. Read fresh each time, so a revocation applies at once.
pub fn check_access(
    principals: &Principals,
    state: &State,
    principal_id: &str,
    bot_id: &str,
    project_id: Option<&str>,
    resource: Option<&Resource<'_>>,
) -> Access {
    let run = || -> Result<Access, Refusal> {
        let principal = principals
            .principal(js::trim(principal_id))
            .ok()
            .flatten()
            .filter(|_| !js::trim(principal_id).is_empty())
            .ok_or_else(|| Refusal::new("not_found", "That external agent no longer exists."))?;
        if principal.text("status") != Some("active") {
            return Err(Refusal::new("revoked", "This external agent's access was revoked."));
        }
        if let Some(credentials) = principal.at("credentials").as_array()
            && !credentials.iter().any(|credential| credential.text("status") == Some("active"))
        {
            return Err(Refusal::new("revoked", "This external agent has no active credentials."));
        }
        let policy: Policy = principals.effective_policy(principal_id).map_err(|fault| Refusal::new("internal", fault.message()))?;
        if let Some(project) = project_id {
            Refusal::check(decide(&policy, principal_id, "project.read", &json!({"id": project})))?;
        }
        if let Some(resource) = resource
            && !resource.kind.is_empty()
            && !resource.id.is_empty()
        {
            for action in resource.actions {
                Refusal::check(decide(&policy, principal_id, &format!("{}.{action}", resource.kind), &json!({"id": resource.id})))?;
            }
        }
        let bot = state
            .bots()
            .iter()
            .find(|bot| bot.id == bot_id && bot.hidden != Some(true))
            .ok_or_else(|| Refusal::new("no_bot", "No local bot is available to coordinate with that external agent."))?;
        if let Some(project_id) = project_id {
            let project = state.key("projects").as_array().into_iter().flatten().find(|project| project.text("id") == Some(project_id));
            let Some(project) = project else { return Err(Refusal::new("not_found", "This project no longer exists.")) };
            if !rules::can_use_project(state, bot, project) {
                return Err(Refusal::new("bot_project_denied", format!("{} has no access to {}.", bot.name, js::string(project.at("name")))));
            }
        }
        Refusal::check(principals.may_receive(principal_id, &bot.id).map_err(|fault| Refusal::new("internal", fault.message()))?)?;
        Refusal::check(decide(&policy, principal_id, "bot.view", &json!({"botId": bot.id})))?;
        Refusal::check(decide(&policy, principal_id, "bot.send", &json!({"botId": bot.id})))?;
        let attribution = principals.message_from(js::trim(principal_id), None).ok().flatten();
        Ok(Access::Granted { principal, bot_id: bot.id.clone(), bot_name: bot.name.clone(), attribution })
    };
    run().unwrap_or_else(Access::from)
}

/// The bot that relays to the agent: the first of the preferred bots and then every visible bot whose Inbox with the agent holds
/// all the grants. When none does, the first refusal says why.
pub fn resolve_relay(
    principals: &Principals,
    state: &State,
    principal_id: &str,
    preferred: &[String],
    project_id: Option<&str>,
    resource: Option<&Resource<'_>>,
) -> Access {
    let mut candidates: Vec<&str> = Vec::new();
    let visible = state.bots().iter().filter(|bot| bot.hidden != Some(true)).map(|bot| bot.id.as_str());
    for id in preferred.iter().map(String::as_str).chain(visible) {
        if !id.is_empty() && !candidates.contains(&id) {
            candidates.push(id);
        }
    }
    let mut first = None;
    for bot in candidates {
        let access = check_access(principals, state, principal_id, bot, project_id, resource);
        if matches!(access, Access::Granted { .. }) {
            return access;
        }
        first.get_or_insert(access);
    }
    first.unwrap_or_else(|| Access::refused("not_granted", "No local bot has bidirectional Inbox access for that external agent."))
}

// ── cycle and hop-depth guards ──────────────────────────────────────────────────────────────────

/// `{ depth, workflows, tasks, actors }` of a lineage that may be anything.
pub fn normalize_lineage(raw: &Value) -> Value {
    if !raw.is_object() {
        return json!({"depth": 0, "workflows": [], "tasks": [], "actors": []});
    }
    let clean = |list: &Value| -> Vec<String> {
        let mut seen: Vec<String> = Vec::new();
        for value in list.as_array().into_iter().flatten() {
            if let Some(text) = value.as_str().map(js::trim).filter(|text| !text.is_empty())
                && !seen.iter().any(|held| held == text)
            {
                seen.push(text.to_owned());
            }
        }
        let skip = seen.len().saturating_sub(32);
        seen.split_off(skip)
    };
    let depth = js::integer(raw.at("depth")).filter(|depth| *depth > 0).unwrap_or(0);
    json!({"depth": depth, "workflows": clean(raw.at("workflows")), "tasks": clean(raw.at("tasks")), "actors": clean(raw.at("actors"))})
}

/// The lineage one hop further, with the workflow, task and actor of that hop added.
pub fn advance_lineage(raw: &Value, workflow: Option<&str>, task: Option<&str>, actor: Option<&str>) -> Value {
    let prev = normalize_lineage(raw);
    let add = |key: &str, value: Option<&str>| -> Vec<String> {
        let mut list: Vec<String> = prev.texts(key).into_iter().map(str::to_owned).collect();
        if let Some(value) = value.filter(|value| !value.is_empty())
            && !list.iter().any(|held| held == value)
        {
            list.push(value.to_owned());
            let skip = list.len().saturating_sub(32);
            list = list.split_off(skip);
        }
        list
    };
    json!({
        "depth": prev.at("depth").as_i64().unwrap_or(0) + 1,
        "workflows": add("workflows", workflow), "tasks": add("tasks", task), "actors": add("actors", actor),
    })
}

fn depth_of(lineage: &Value) -> i64 {
    normalize_lineage(lineage).at("depth").as_i64().unwrap_or(0)
}

/// Blocks an agent that reviews its own work, and handoffs that go on without end. `Err` is the reason.
pub fn check_task_cycle(task: &Value, principal_id: &str, role: &str) -> Result<(), String> {
    if role == "review" {
        let assignee = task_assignee(Some(task));
        let own = assignee.is_some_and(|actor| actor.kind == "external" && actor.id == principal_id);
        if own || task.at("externalAttribution").text("agentId") == Some(principal_id) {
            return Err("An external agent cannot review a task it is assigned to or produced.".into());
        }
    }
    if Some(js::to_number(task.at("externalHops"))).filter(|hops| !hops.is_nan()).unwrap_or(0.0) >= MAX_EXTERNAL_HOPS as f64 {
        return Err("Stopped after too many external agent handoffs to prevent a loop.".into());
    }
    if depth_of(task.at("externalLineage")) >= MAX_EXTERNAL_HOPS {
        return Err("Stopped after too many cross-workflow external hops to prevent a loop.".into());
    }
    Ok(())
}

/// Blocks a workflow that a task update started from starting itself again.
pub fn check_workflow_trigger_cycle(workflow: &str, task: &Value) -> Result<(), String> {
    let lineage = normalize_lineage(task.at("externalLineage"));
    if lineage.texts("workflows").contains(&workflow) {
        return Err("Blocked recursive workflow cycle through task updates.".into());
    }
    if lineage.at("depth").as_i64().unwrap_or(0) >= MAX_EXTERNAL_HOPS {
        return Err("Blocked workflow trigger: maximum external handoff depth reached.".into());
    }
    Ok(())
}

/// Blocks a workflow step that changes a task from coming back to a task that is already in the run's lineage.
pub fn check_workflow_output_cycle(run: &Value, task_id: Option<&str>, action: &str) -> Result<(), String> {
    let lineage = normalize_lineage(run.at("lineage"));
    if lineage.at("depth").as_i64().unwrap_or(0) >= MAX_EXTERNAL_HOPS {
        return Err("Blocked task update: maximum external handoff depth reached.".into());
    }
    if let Some(task) = task_id.filter(|task| !task.is_empty())
        && lineage.texts("tasks").contains(&task)
        && (action == "move" || action == "assign")
    {
        return Err(format!("Blocked workflow-to-task cycle on task {task}."));
    }
    Ok(())
}

// ── prompt framing, mentions and verdicts ───────────────────────────────────────────────────────

/// The request's text with `@Name` in front, cut to what the Inbox takes.
pub fn format_prompt(name: &str, body: &str) -> String {
    let name = js::trim(name);
    let prefix = format!("@{} ", if name.is_empty() { "Agent" } else { name });
    let full = format!("{prefix}{}", js::trim(body));
    if full.len() <= MAX_EXTERNAL_PROMPT_BYTES {
        return full;
    }
    let suffix = "\n… (truncated)";
    let budget = MAX_EXTERNAL_PROMPT_BYTES.saturating_sub(suffix.len()).max(256);
    let prefix_len = js::len(&prefix);
    // The JavaScript cuts by UTF-16 units, and a cut can split a pair: the half left over is written as U+FFFD, as UTF-8 writes it.
    let mut units: Vec<u16> = full.encode_utf16().collect();
    let size = |units: &[u16]| String::from_utf16_lossy(units).len();
    while size(&units) > budget && units.len() > prefix_len {
        let excess = size(&units) - budget;
        let keep = prefix_len.max(units.len().saturating_sub(1.max(excess.div_ceil(2))));
        units.truncate(keep);
    }
    let out = String::from_utf16_lossy(&units);
    format!("{}{suffix}", js::trim_end(&out))
}

/// Removes the `@Bot` an outside agent's message must start with.
pub fn strip_mention(text: &Value, bot_name: &str) -> String {
    let raw = text.as_str().map(js::trim).unwrap_or_default();
    if raw.is_empty() || bot_name.is_empty() {
        return raw.to_owned();
    }
    let target = format!("@{}", bot_name.to_lowercase());
    let lower = raw.to_lowercase();
    if !lower.starts_with(&target) {
        return raw.to_owned();
    }
    let at = js::len(&target);
    let boundary = js::slice(raw, at, at + 1);
    if !boundary.is_empty() && !boundary.chars().next().is_some_and(|c| js::is_space(c) || ",:;.!?".contains(c)) {
        return raw.to_owned();
    }
    static LEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\s,:;.\-]+").unwrap_or_else(|_| unreachable!()));
    js::trim(&LEAD.replace(js::slice(raw, at, usize::MAX), "")).to_owned()
}

const APPROVE: [&str; 5] = ["approved", "approve", "pass", "passed", "lgtm"];
const REJECT: [&str; 8] = ["changes_requested", "changes requested", "request_changes", "request changes", "reject", "rejected", "fail", "failed"];

fn decision_of(word: &str) -> Option<&'static str> {
    if APPROVE.contains(&word) {
        Some("approved")
    } else if REJECT.contains(&word) {
        Some("changes_requested")
    } else {
        None
    }
}

/// A reviewer's reply as `{ decision: "approved" | "changes_requested" | null, note }`. A reply that doesn't say so plainly never
/// approves.
pub fn parse_verdict(reply: &Value, bot_name: &str) -> Value {
    let cleaned = strip_mention(reply, bot_name);
    if cleaned.is_empty() {
        return json!({"decision": null, "note": ""});
    }
    if cleaned.starts_with('{') {
        let Ok(object) = serde_json::from_str::<Value>(&cleaned) else { return json!({"decision": null, "note": cleaned}) };
        if object.is_object() {
            let raw = object.text("decision").or_else(|| object.text("verdict")).unwrap_or_default();
            let word = js::trim(raw).to_lowercase();
            let note = ["note", "feedback", "reason", "comment"]
                .iter()
                .map(|key| object.at(key))
                .find(|value| !value.is_null())
                .map(|value| js::trim(&js::string(value)).to_owned())
                .unwrap_or_default();
            if let Some(decision) = decision_of(&word) {
                return json!({"decision": decision, "note": note});
            }
        }
    }
    static LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?im)^(?:verdict|decision)\s*:\s*(approved|approve|pass|passed|changes_requested|changes requested|request_changes|request changes|reject|rejected|fail|failed)\b(?:[ \t]*[-–—:.]?[ \t]*(.*))?$",
        )
        .unwrap_or_else(|_| unreachable!())
    });
    if let Some(found) = LINE.captures(&cleaned) {
        let word = js::trim(&found[1]).to_lowercase();
        let whole = found.get(0).map(|m| m.as_str()).unwrap_or_default();
        let rest = js::trim(&cleaned.replacen(whole, "", 1)).to_owned();
        let inline = js::trim(found.get(2).map(|m| m.as_str()).unwrap_or_default()).to_owned();
        let note = js::trim(&[inline, rest].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n")).to_owned();
        if let Some(decision) = decision_of(&word) {
            return json!({"decision": decision, "note": note});
        }
    }
    json!({"decision": null, "note": cleaned})
}

/// The media type of a file name.
pub fn media_type(name: &str) -> &'static str {
    let ext = name.rfind('.').filter(|at| *at > 0).map(|at| name[at..].to_lowercase()).unwrap_or_default();
    MEDIA_TYPES.iter().find(|(known, _)| *known == ext).map_or("application/octet-stream", |(_, media)| media)
}

/// A file name that is safe to show an outside agent: no separators or control characters, at most 255 units.
pub fn clean_file_name(raw: &str) -> Option<String> {
    let replaced: String = raw.chars().map(|c| if matches!(c, '/' | '\\') || (c as u32) < 0x20 || c as u32 == 0x7f { '_' } else { c }).collect();
    let name = js::head(&replaced, 255).to_owned();
    if name.is_empty() || name == "." || name == ".." { None } else { Some(name) }
}

/// A cancelled event for a request nobody can reach any more (`gone:` for one the Inbox forgot).
pub fn cancelled_event(prefix: &str, request_id: &str, bot_id: &str, at: i64) -> Value {
    json!({"eventId": format!("{prefix}:{request_id}"), "type": "cancel", "state": "cancelled", "at": at, "sender": {"kind": "bot", "id": bot_id}})
}

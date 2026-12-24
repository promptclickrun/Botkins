//! A project's calls: artifacts, notebook, a channel's shared work, Coordinator, routing, the Botkins Router,
//! task pipelines and jobs. Each is cut to its shape before the computer's app sees it. It follows
//! `projectArtifactArgs`, `notebookArgs`, `channelWorkArgs`, `coordinatorArgs`, `decisionArgs`, `routerArgs`,
//! `pipelineArgs` and `jobArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, boolean, g, has, is_true, json_len, len, nullish, obj, plain, refusal, s, text, whole, yes};
use crate::agent::project_prompt_options;
use crate::checks::{clean, re};
use crate::methods::{
    CHANNEL_WORK_METHODS, COORDINATOR_METHODS, DECISION_METHODS, JOB_METHODS, NOTEBOOK_METHODS, PIPELINE_METHODS, PROJECT_ARTIFACT_METHODS, ROUTER_METHODS,
};
use crate::plugins::unique;

static MODEL: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.:/@+~-]{1,128}$"));
static PROVIDER: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.-]{1,64}$"));
static HASH: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9a-f]{1,64}$"));

const NOTEBOOK_KINDS: [&str; 4] = ["blocker", "decision", "handoff", "finding"];
const NOTEBOOK_VIEWS: [&str; 3] = ["overview", "journal", "wiki"];
/// A query's words and filters, and their longest. The computer reads each again.
const NOTEBOOK_FILTERS: [(&str, usize); 8] =
    [("history", 80), ("query", 200), ("author", 200), ("topic", 120), ("task", 200), ("since", 64), ("until", 64), ("cursor", 200)];
/// A note's optional facts, and their longest. The computer says who wrote it, never the phone.
const NOTEBOOK_FACTS: [(&str, usize); 6] = [("topic", 120), ("branch", 200), ("pr", 200), ("commit", 200), ("artifact", 4096), ("replaces", 80)];
const ROUTER_TIERS: [&str; 4] = ["fast", "balanced", "frontier", "reviewer"];

/// A project's id: a text of 1 to 200 characters. `no_nul` also refuses a NUL.
fn project_id(value: A, no_nul: bool) -> Result<Value> {
    match text(value) {
        Some(id) if !id.is_empty() && len(id) <= 200 && !(no_nul && id.contains('\0')) => Ok(s(id)),
        _ => Err(refusal("Unknown project")),
    }
}

/// A project's artifacts ("project-artifacts-v1"): the project's id, and for the two that change the list an artifact's id.
pub fn project_artifact_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !PROJECT_ARTIFACT_METHODS.contains(&method) {
        return Ok(None);
    }
    let project = project_id(arg(args, 0), false)?;
    if method == "projectArtifacts" {
        return Ok(Some(vec![project]));
    }
    if !text(arg(args, 1)).is_some_and(|artifact| !artifact.is_empty() && len(artifact) <= 4096 && !artifact.contains('\0')) {
        return Err(refusal("This artifact no longer exists."));
    }
    Ok(Some(vec![project, args[1].clone()]))
}

/// The id of something of a channel: a text of 1 to 200 characters with no NUL.
fn channel_id(value: A, what: &str) -> Result<Value> {
    match text(value) {
        Some(id) if !id.is_empty() && len(id) <= 200 && !id.contains('\0') => Ok(s(id)),
        _ => Err(refusal(&format!("This {what} no longer exists."))),
    }
}

/// A text of a channel's, which may be empty.
fn channel_text(value: A, max: usize, what: &str) -> Result<Value> {
    match text(value) {
        Some(words) if len(words) <= max && !words.contains('\0') => Ok(s(words)),
        _ => Err(refusal(&format!("Keep {what} to {max} characters or fewer."))),
    }
}

/// The `updatedAt` an edit started from, when it says one.
fn stamp(value: A) -> Result<Option<Value>> {
    match value {
        None => Ok(None),
        Some(at) if at.as_f64().is_some_and(f64::is_finite) => Ok(Some(at.clone())),
        _ => Err(refusal("Read this again before changing it.")),
    }
}

/// What to change of a channel, or what it was when the edit began.
fn channel_details(value: A) -> Result<Value> {
    if !plain(value) {
        return Err(refusal("Choose what to change."));
    }
    let mut out = Map::new();
    if let Some(title) = g(value, "title") {
        out.insert("title".into(), channel_text(Some(title), 120, "the name")?);
    }
    if let Some(purpose) = g(value, "purpose") {
        out.insert("purpose".into(), channel_text(Some(purpose), 2000, "the description")?);
    }
    if let Some(lead) = g(value, "leadId") {
        out.insert("leadId".into(), if lead.is_null() { Value::Null } else { channel_id(Some(lead), "bot")? });
    }
    if let Some(bots) = g(value, "botIds") {
        let Some(bots) = bots.as_array().filter(|bots| bots.len() <= 32) else { return Err(refusal("Choose this channel's bots.")) };
        out.insert("botIds".into(), Value::Array(bots.iter().map(|bot| channel_id(Some(bot), "bot")).collect::<Result<_>>()?));
    }
    Ok(Value::Object(out))
}

/// A channel's calls ("channel-work-v1"): the channel's id, then what the call takes.
pub fn channel_work_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !CHANNEL_WORK_METHODS.contains(&method) {
        return Ok(None);
    }
    let channel = channel_id(arg(args, 0), "channel")?;
    let input = arg(args, 1);
    Ok(Some(match method {
        "channelWork.update" => {
            let mut out = vec![channel, channel_details(input)?];
            if !nullish(arg(args, 2)) {
                out.push(channel_details(arg(args, 2))?);
            }
            out
        }
        "channelWork.saveGoal" => {
            if !plain(input) {
                return Err(refusal("Write a goal first."));
            }
            let mut goal = Map::new();
            if let Some(id) = g(input, "id") {
                goal.insert("id".into(), channel_id(Some(id), "goal")?);
            }
            if let Some(words) = g(input, "text") {
                goal.insert("text".into(), channel_text(Some(words), 500, "a goal")?);
            }
            if let Some(done) = g(input, "done") {
                goal.insert("done".into(), Value::Bool(yes(Some(done))));
            }
            if let Some(base) = stamp(g(input, "base"))? {
                goal.insert("base".into(), base);
            }
            vec![channel, Value::Object(goal)]
        }
        // The person goes in after these (`device_call`): a missing stamp keeps its place.
        "channelWork.removeGoal" => vec![channel, channel_id(input, "goal")?, stamp(arg(args, 2).filter(|base| !base.is_null()))?.unwrap_or(Value::Null)],
        "channelWork.saveBrief" => {
            let mut out = vec![channel, channel_text(input, 20_000, "the brief")?];
            if let Some(base) = arg(args, 2) {
                out.push(if base.is_null() { Value::Null } else { stamp(Some(base))?.unwrap_or(Value::Null) });
            }
            out
        }
        "channelWork.restore" => vec![channel, channel_id(input, "version")?],
        "channelWork.attachRepo" => {
            if !plain(input) {
                return Err(refusal("Enter a GitHub repository as owner/repo or a GitHub URL."));
            }
            let mut repo = Map::new();
            repo.insert("repository".into(), channel_text(g(input, "repository"), 512, "the repository")?);
            if let Some(base) = g(input, "base") {
                repo.insert("base".into(), channel_text(Some(base), 250, "the branch")?);
            }
            vec![channel, Value::Object(repo)]
        }
        "channelWork.syncRepo" => vec![channel, Value::Bool(yes(input))],
        "channelWork.resolveConflict" => vec![channel, channel_id(input, "branch")?],
        _ => vec![channel],
    }))
}

/// A text of at most `max` characters with no NUL; empty is allowed.
fn fits(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|value| len(value) <= max && !value.contains('\0'))
}

fn kind_list() -> String {
    NOTEBOOK_KINDS.join(", ")
}

/// A project's notebook ("project-notebook-v1"): a project id first, then a query, a note of the owner's own or a note's id and a reason.
pub fn notebook_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !NOTEBOOK_METHODS.contains(&method) {
        return Ok(None);
    }
    let project = project_id(arg(args, 0), true)?;
    let second = arg(args, 1);
    Ok(Some(match method {
        "projectNotebook" => {
            if nullish(second) {
                return Ok(Some(vec![project]));
            }
            if !plain(second) {
                return Err(refusal("Choose what the notebook shows."));
            }
            let mut out = Map::new();
            if let Some(view) = g(second, "view") {
                if !view.as_str().is_some_and(|view| NOTEBOOK_VIEWS.contains(&view)) {
                    return Err(refusal("Choose overview, journal or wiki."));
                }
                out.insert("view".into(), view.clone());
            }
            if let Some(kind) = g(second, "kind") {
                if !kind.as_str().is_some_and(|kind| NOTEBOOK_KINDS.contains(&kind)) {
                    return Err(refusal(&format!("A note's kind is one of {}.", kind_list())));
                }
                out.insert("kind".into(), kind.clone());
            }
            for (key, max) in NOTEBOOK_FILTERS {
                let Some(value) = g(second, key) else { continue };
                if !fits(value, max) {
                    return Err(refusal(&format!("Use up to {max} characters for the notebook's {key}.")));
                }
                out.insert(key.into(), value.clone());
            }
            if let Some(limit) = g(second, "limit") {
                if !whole(Some(limit), 1.0, 100.0) {
                    return Err(refusal("Choose a limit from 1 to 100."));
                }
                out.insert("limit".into(), limit.clone());
            }
            vec![project, Value::Object(out)]
        }
        "saveProjectNote" => {
            if !plain(second) {
                return Err(refusal("Write a note: its kind and its text."));
            }
            if !g(second, "kind").and_then(Value::as_str).is_some_and(|kind| NOTEBOOK_KINDS.contains(&kind)) {
                return Err(refusal(&format!("A note's kind is one of {}.", kind_list())));
            }
            let words = text(g(second, "text")).filter(|words| !js::trim(words).is_empty() && !words.contains('\0'));
            let Some(words) = words else { return Err(refusal("Write the note first.")) };
            if len(js::trim(words)) > 600 {
                return Err(refusal("Keep a note under 600 characters."));
            }
            let mut out = Map::new();
            out.insert("kind".into(), g(second, "kind").cloned().unwrap_or(Value::Null));
            out.insert("text".into(), s(words));
            for (key, max) in NOTEBOOK_FACTS {
                let Some(value) = g(second, key).filter(|value| !value.is_null() && value.as_str() != Some("")) else { continue };
                if !fits(value, max) {
                    return Err(refusal(&format!("Use up to {max} characters for the note's {key}.")));
                }
                out.insert(key.into(), value.clone());
            }
            if let Some(suggest) = g(second, "suggestWiki") {
                let Some(suggest) = boolean(Some(suggest)) else { return Err(refusal("Use true or false for suggestWiki.")) };
                out.insert("suggestWiki".into(), Value::Bool(suggest));
            }
            vec![project, Value::Object(out)]
        }
        _ => {
            if !text(second).is_some_and(|note| !note.is_empty() && len(note) <= 80 && !note.contains('\0')) {
                return Err(refusal("There is no note with that id."));
            }
            let reason = arg(args, 2);
            if reason.is_none_or(|reason| reason.is_null() || reason.as_str() == Some("")) {
                return Ok(Some(vec![project, args[1].clone()]));
            }
            if !reason.is_some_and(|reason| fits(reason, 200)) {
                return Err(refusal("Keep the reason under 200 characters."));
            }
            vec![project, args[1].clone(), args[2].clone()]
        }
    }))
}

/// A text that says something: not empty, at most `max` characters, no NUL.
fn says(value: A, max: usize) -> bool {
    text(value).is_some_and(|value| !value.is_empty() && len(value) <= max && !value.contains('\0'))
}

/// A decision model as a paired device names it ("decision-routing-v1"): `{ provider, model }`.
fn decision_model_arg(model: A) -> Result<Value> {
    let provider =
        g(model, "provider").filter(|provider| provider.as_str().is_some_and(|provider| ["openrouter", "foundry", "openai-api"].contains(&provider)));
    let name = text(g(model, "model")).filter(|name| MODEL.is_match(name));
    match (plain(model), provider, name) {
        (true, Some(provider), Some(name)) => Ok(obj([("provider", provider.clone()), ("model", s(name))])),
        _ => Err(refusal("Choose a decision model, or none.")),
    }
}

/// A project's routing setting, cut to its shape; the computer checks the rest.
fn routing_arg(routing: A) -> Result<Value> {
    if !plain(routing) {
        return Err(refusal("Choose how this project routes messages."));
    }
    let sensitivity = g(routing, "sensitivity").filter(|value| !value.is_null());
    if sensitivity.is_some_and(|value| !matches!(value.as_str(), Some("conservative" | "balanced"))) {
        return Err(refusal("Choose conservative or balanced."));
    }
    if g(routing, "gateWakes").is_some_and(|value| !value.is_null() && !value.is_boolean()) {
        return Err(refusal("Turn result-card wake gating on or off."));
    }
    let mut out = Map::new();
    match g(routing, "model") {
        Some(model) if model.as_str() == Some("off") => {
            out.insert("model".into(), s("off"));
        }
        Some(model) if !model.is_null() => {
            out.insert("model".into(), decision_model_arg(Some(model))?);
        }
        _ => {}
    }
    if let Some(sensitivity) = sensitivity {
        out.insert("sensitivity".into(), sensitivity.clone());
    }
    if yes(g(routing, "gateWakes")) {
        out.insert("gateWakes".into(), Value::Bool(true));
    }
    Ok(Value::Object(out))
}

/// A project's Coordinator calls ("project-coordinator-v1"): a project id first, then a coordinator, a Brief's text, or a thread to start.
pub fn coordinator_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !COORDINATOR_METHODS.contains(&method) {
        return Ok(None);
    }
    let project = project_id(arg(args, 0), true)?;
    Ok(Some(match method {
        "projectBrief" | "projectThreadStatus" => vec![project],
        "setProjectBrief" => {
            if text(arg(args, 1)).is_none_or(|brief| len(brief) > 20000) {
                return Err(refusal("A brief holds up to 20,000 characters."));
            }
            vec![project, args[1].clone()]
        }
        "setProjectCoordinator" => {
            let coordinator = arg(args, 1);
            if nullish(coordinator) {
                return Ok(Some(vec![project, Value::Null]));
            }
            if !plain(coordinator) || !says(g(coordinator, "botId"), 256) {
                return Err(refusal("Choose the bot that coordinates this project."));
            }
            let model = g(coordinator, "model").filter(|model| !model.is_null());
            if model.is_some_and(|model| !model.is_object() || !says(g(Some(model), "model"), 200)) {
                return Err(refusal("Choose a model for the coordinator, or none."));
            }
            let thinking = g(coordinator, "thinking").filter(|thinking| !thinking.is_null());
            if thinking.is_some_and(|thinking| !thinking.as_str().is_some_and(|thinking| ["low", "medium", "high", "xhigh"].contains(&thinking))) {
                return Err(refusal("Choose low, medium, high or xhigh thinking, or none."));
            }
            let mut out = Map::new();
            out.insert("botId".into(), g(coordinator, "botId").cloned().unwrap_or(Value::Null));
            if let Some(model) = model {
                let mut kept = Map::new();
                kept.insert("model".into(), g(Some(model), "model").cloned().unwrap_or(Value::Null));
                for key in ["provider", "source"] {
                    if let Some(value) = g(Some(model), key).filter(|value| says(Some(value), 200)) {
                        kept.insert(key.into(), value.clone());
                    }
                }
                out.insert("model".into(), Value::Object(kept));
            }
            if let Some(thinking) = thinking {
                out.insert("thinking".into(), thinking.clone());
            }
            if let Some(routing) = g(coordinator, "routing").filter(|routing| !routing.is_null()) {
                out.insert("routing".into(), routing_arg(Some(routing))?);
            }
            vec![project, Value::Object(out)]
        }
        _ => {
            let options = project_prompt_options(arg(args, 1))?;
            let (bot, prompt, where_, title) = (options.get("botId"), options.get("prompt"), options.get("where"), options.get("title"));
            if !says(bot, 256) {
                return Err(refusal("Choose the bot for this thread."));
            }
            if !text(prompt).is_some_and(|prompt| !js::trim(prompt).is_empty() && len(prompt) <= 32000) {
                return Err(refusal("Give the thread a prompt."));
            }
            if where_.is_some_and(|where_| !where_.as_str().is_some_and(|where_| ["worktree", "checkout", "chat"].contains(&where_))) {
                return Err(refusal("Choose worktree, checkout or chat."));
            }
            if title.is_some_and(|title| !says(Some(title), 200)) {
                return Err(refusal("A title is 200 characters at most."));
            }
            let mut out = Map::new();
            out.insert("botId".into(), bot.cloned().unwrap_or(Value::Null));
            out.insert("prompt".into(), prompt.cloned().unwrap_or(Value::Null));
            for (key, value) in [("where", where_), ("title", title)] {
                if let Some(value) = value.filter(|value| is_true(Some(value))) {
                    out.insert(key.into(), value.clone());
                }
            }
            vec![project, Value::Object(out)]
        }
    }))
}

/// Decision-model calls ("decision-routing-v1"): none, or a project, a sample message and an optional model.
pub fn decision_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !DECISION_METHODS.contains(&method) {
        return Ok(None);
    }
    if method == "decisionModels" {
        return Ok(Some(Vec::new()));
    }
    let project = project_id(arg(args, 0), true)?;
    if !text(arg(args, 1)).is_some_and(|sample| !js::trim(sample).is_empty() && len(sample) <= 4000) {
        return Err(refusal("Write a sample message of up to 4,000 characters."));
    }
    let mut out = vec![project, args[1].clone()];
    if let Some(model) = arg(args, 2).filter(|model| !model.is_null()) {
        out.push(decision_model_arg(Some(model))?);
    }
    Ok(Some(out))
}

/// A list of at most four Router roles. An empty one passes unless `some` asks for one.
fn role_list(list: A, some: bool) -> bool {
    list.and_then(Value::as_array).is_some_and(|roles| {
        roles.len() <= ROUTER_TIERS.len()
            && (!some || !roles.is_empty())
            && roles.iter().all(|role| role.as_str().is_some_and(|role| ROUTER_TIERS.contains(&role)))
    })
}

/// A Router model: a provider, a model and a source as short texts.
fn router_model_fine(model: A) -> bool {
    let source = g(model, "source");
    plain(model)
        && text(g(model, "provider")).is_some_and(|provider| PROVIDER.is_match(provider))
        && says(g(model, "model"), 200)
        && source.is_none_or(|source| source.as_str().is_some_and(|source| len(source) <= 64))
}

fn roles_value(list: A) -> Value {
    Value::Array(unique(list.and_then(Value::as_array).map_or(&[][..], Vec::as_slice)))
}

/// Botkins Router calls ("model-router-v1"): none, a patch of `{ enabled?, pool?, preferPlan? }`, or `{ edit }` of one model.
pub fn router_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !ROUTER_METHODS.contains(&method) {
        return Ok(None);
    }
    if method == "routerStatus" {
        return Ok(Some(Vec::new()));
    }
    let patch = arg(args, 0);
    // One model's roles against what the device showed ("model-router-edit-v1"): the computer checks it is still so.
    if plain(patch) && has(patch, "edit") {
        let edit = g(patch, "edit");
        let expect = g(edit, "expect");
        let one_key = patch.and_then(Value::as_object).is_some_and(|map| map.len() == 1);
        let fine = one_key
            && plain(edit)
            && router_model_fine(edit)
            && role_list(g(edit, "roles"), false)
            && expect.is_some_and(|expect| expect.is_object() || expect.is_array())
            && role_list(g(expect, "roles"), false)
            && g(expect, "enabled").is_some_and(Value::is_boolean)
            && g(expect, "turnsOff").is_none_or(Value::is_boolean);
        if !fine {
            return Err(refusal("Choose a Router model and its roles."));
        }
        let mut model = Map::new();
        model.insert("provider".into(), g(edit, "provider").cloned().unwrap_or(Value::Null));
        model.insert("model".into(), g(edit, "model").cloned().unwrap_or(Value::Null));
        if let Some(source) = g(edit, "source").filter(|source| is_true(Some(source))) {
            model.insert("source".into(), source.clone());
        }
        model.insert("roles".into(), roles_value(g(edit, "roles")));
        let mut kept = Map::new();
        kept.insert("roles".into(), roles_value(g(expect, "roles")));
        kept.insert("enabled".into(), g(expect, "enabled").cloned().unwrap_or(Value::Null));
        if yes(g(expect, "turnsOff")) {
            kept.insert("turnsOff".into(), Value::Bool(true));
        }
        model.insert("expect".into(), Value::Object(kept));
        return Ok(Some(vec![obj([("edit", Value::Object(model))])]));
    }
    if !plain(patch) || patch.and_then(Value::as_object).is_some_and(|map| map.keys().any(|key| !["enabled", "pool", "preferPlan"].contains(&key.as_str()))) {
        return Err(refusal("Choose Botkins Router settings."));
    }
    if g(patch, "enabled").is_some_and(|enabled| !enabled.is_boolean()) {
        return Err(refusal("Turn Botkins Router on or off."));
    }
    if g(patch, "preferPlan").is_some_and(|prefer| !prefer.is_boolean()) {
        return Err(refusal("Choose whether to prefer plan models."));
    }
    let mut out = Map::new();
    for key in ["enabled", "preferPlan"] {
        if let Some(value) = g(patch, key) {
            out.insert(key.into(), value.clone());
        }
    }
    if let Some(pool) = g(patch, "pool") {
        let Some(pool) = pool.as_array().filter(|pool| pool.len() <= 48) else { return Err(refusal("Choose up to 48 Router models.")) };
        let mut kept = Vec::new();
        for entry in pool {
            let entry = Some(entry);
            // `roles` (1 to 4 of the four) is multi-role; `tier` alone is an older device's single role. Both pass on.
            let roles_bad = g(entry, "roles").is_some_and(|roles| !role_list(Some(roles), true));
            let tier = g(entry, "tier");
            let tier_bad = tier.is_some_and(|tier| !tier.as_str().is_some_and(|tier| ROUTER_TIERS.contains(&tier)));
            if !router_model_fine(entry) || tier_bad || roles_bad {
                return Err(refusal("Choose a Router model and its roles."));
            }
            let mut model = Map::new();
            model.insert("provider".into(), g(entry, "provider").cloned().unwrap_or(Value::Null));
            model.insert("model".into(), g(entry, "model").cloned().unwrap_or(Value::Null));
            for key in ["source", "tier"] {
                if let Some(value) = g(entry, key).filter(|value| is_true(Some(value))) {
                    model.insert(key.into(), value.clone());
                }
            }
            if g(entry, "roles").is_some() {
                model.insert("roles".into(), roles_value(g(entry, "roles")));
            }
            kept.push(Value::Object(model));
        }
        out.insert("pool".into(), Value::Array(kept));
    }
    Ok(Some(vec![Value::Object(out)]))
}

/// An id of what a pipeline call names, or the refusal `Unknown {what}`.
fn pipeline_id(value: A, what: &str) -> Result<Value> {
    match text(value) {
        Some(id) if !id.is_empty() && len(id) <= 200 && !id.contains('\0') => Ok(s(id)),
        _ => Err(refusal(&format!("Unknown {what}"))),
    }
}

fn optional_pipeline_id(value: A, what: &str) -> Result<Value> {
    if nullish(value) || text(value) == Some("") { Ok(Value::Null) } else { pipeline_id(value, what) }
}

fn pipeline_note(value: A) -> Result<Value> {
    if nullish(value) {
        return Ok(s(""));
    }
    if text(value).is_none_or(|note| len(note) > 4000) {
        return Err(refusal("A note is 4,000 characters at most."));
    }
    Ok(value.cloned().unwrap_or(Value::Null))
}

/// Task pipelines ("task-pipelines-v1"): ids as plain strings, a gate's decision, a note, and of a pipeline its name, description, project and stages.
pub fn pipeline_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !PIPELINE_METHODS.contains(&method) {
        return Ok(None);
    }
    let (first, second) = (arg(args, 0), arg(args, 1));
    Ok(Some(match method {
        "taskPipelines" => vec![optional_pipeline_id(first, "project")?],
        "deleteTaskPipeline" => vec![pipeline_id(first, "pipeline")?],
        "setProjectPipeline" => vec![pipeline_id(first, "project")?, optional_pipeline_id(second, "pipeline")?],
        "setProjectShipBypassRules" => {
            let Some(bypass) = boolean(second) else { return Err(refusal("Use true or false for shipBypassRules.")) };
            vec![pipeline_id(first, "project")?, Value::Bool(bypass)]
        }
        "setTaskPipeline" => vec![pipeline_id(first, "task")?, optional_pipeline_id(second, "pipeline")?],
        "moveTaskStage" => vec![pipeline_id(first, "task")?, pipeline_id(second, "stage")?, pipeline_note(arg(args, 2))?],
        "taskStageGate" => {
            if !matches!(text(second), Some("approve" | "send_back" | "ship")) {
                return Err(refusal("Use approve, send_back or ship."));
            }
            vec![pipeline_id(first, "task")?, args[1].clone(), pipeline_note(arg(args, 2))?]
        }
        _ => {
            if !plain(first) {
                return Err(refusal("Give the pipeline a name and its stages."));
            }
            if !text(g(first, "name")).is_some_and(|name| !js::trim(name).is_empty() && len(name) <= 80) {
                return Err(refusal("Give the pipeline a name (80 characters at most)."));
            }
            let stages = g(first, "stages").filter(|stages| stages.as_array().is_some_and(|stages| !stages.is_empty() && stages.len() <= 12));
            let Some(stages) = stages else { return Err(refusal("A pipeline has 1 to 12 stages.")) };
            if json_len(stages) > 120_000 {
                return Err(refusal("These stages are too long."));
            }
            let mut out = Map::new();
            if let Some(id) = g(first, "id").filter(|id| !id.is_null()) {
                out.insert("id".into(), pipeline_id(Some(id), "pipeline")?);
            }
            out.insert("name".into(), g(first, "name").cloned().unwrap_or(Value::Null));
            if let Some(description) = text(g(first, "description")) {
                out.insert("description".into(), s(js::head(description, 500)));
            }
            if let Some(project) = g(first, "projectId") {
                out.insert("projectId".into(), optional_pipeline_id(Some(project), "project")?);
            }
            out.insert("stages".into(), stages.clone());
            vec![Value::Object(out)]
        }
    }))
}

/// An id of what a job call names, or the refusal `Choose a {what}.`.
fn job_id(value: A, what: &str) -> Result<Value> {
    match text(value) {
        Some(id) if !id.is_empty() && len(id) <= 200 && !id.contains('\0') => Ok(s(id)),
        _ => Err(refusal(&format!("Choose a {what}."))),
    }
}

/// A folder in the project, or nothing. An unset one is `undefined` there and written as null in a list.
fn job_folder(value: A) -> Result<Value> {
    if nullish(value) {
        return Ok(Value::Null);
    }
    if clean(value) { Ok(value.cloned().unwrap_or(Value::Null)) } else { Err(refusal("Choose a folder in this project.")) }
}

/// A project's jobs ("project-jobs-v1"): ids and a folder as plain strings, the setup's hash, and of a job's options only the fields the app reads.
pub fn job_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !JOB_METHODS.contains(&method) {
        return Ok(None);
    }
    let (first, second) = (arg(args, 0), arg(args, 1));
    Ok(Some(match method {
        "projectJobSetup" => vec![job_id(first, "project")?, job_folder(second)?],
        "approveJobSetup" => {
            if !text(arg(args, 2)).is_some_and(|hash| HASH.is_match(hash)) {
                return Err(refusal("The setup commands changed. Look at them again."));
            }
            vec![job_id(first, "project")?, job_folder(second)?, args[2].clone()]
        }
        "startProjectJob" => {
            if !plain(second) {
                return Err(refusal("Give the job a prompt."));
            }
            let options = project_prompt_options(second)?;
            let bots = options.get("botIds").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
            if bots.is_empty() || bots.len() > 6 || !bots.iter().all(|bot| bot.as_str().is_some_and(|bot| !bot.is_empty() && len(bot) <= 200)) {
                return Err(refusal("Choose 1 to 6 bots."));
            }
            if !text(options.get("prompt")).is_some_and(|prompt| !js::trim(prompt).is_empty() && len(prompt) <= 32000) {
                return Err(refusal("Give the job a prompt."));
            }
            let mode = options.get("mode");
            if mode.is_some_and(|mode| !mode.as_str().is_some_and(|mode| ["default", "plan", "yolo"].contains(&mode))) {
                return Err(refusal("Choose a mode."));
            }
            let project = job_id(first, "project")?;
            let folder = job_folder(options.get("folder"))?;
            let mut out = Map::new();
            out.insert("botIds".into(), Value::Array(bots.to_vec()));
            out.insert("prompt".into(), options.get("prompt").cloned().unwrap_or(Value::Null));
            out.insert("where".into(), s(if options.get("where").and_then(Value::as_str) == Some("checkout") { "checkout" } else { "worktree" }));
            if !folder.is_null() {
                out.insert("folder".into(), folder);
            }
            if let Some(mode) = mode {
                out.insert("mode".into(), mode.clone());
            }
            if yes(options.get("carry")) {
                out.insert("carry".into(), Value::Bool(true));
            }
            vec![project, Value::Object(out)]
        }
        "bringInJob" => {
            if !nullish(second) && text(second).is_none_or(|message| len(message) > 2000) {
                return Err(refusal("A commit message is 2000 characters at most."));
            }
            let mut out = vec![job_id(first, "job")?];
            out.extend(text(second).filter(|message| !message.is_empty()).map(|_| args[1].clone()));
            out
        }
        _ => vec![job_id(first, "job")?],
    }))
}

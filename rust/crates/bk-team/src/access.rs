//! Agent access: which bots may use which projects. Follows desktop/desktop/access.mjs.
//!
//! `settings.access.allBots` (on by default) lets every bot use everything. With it off, each bot's own grant
//! applies: `bot.access.all`, or the listed projects. Turning access off never deletes anything; it only
//! refuses new turns and hides data from tools. State is a JSON document.

use bk_base::{Result, Value, json, refuse};

use crate::dynamic::{D, find_id, string_of, unique};

/// The grant of a bot made after access control: nothing.
pub fn default_bot_access() -> Value {
    json!({ "all": false, "projects": [] })
}

/// A bot's grant, filling in the default for bots made before access control.
pub fn bot_access(bot: Option<&Value>) -> Value {
    let access = D(bot).g("access");
    json!({ "all": access.g("all").is_true(), "projects": access.g("projects").arr().map_or_else(Vec::new, <[Value]>::to_vec) })
}

/// Whether every bot may use everything: on unless the setting is `false`.
pub fn global_access(state: &Value) -> bool {
    !D::of(state).g("settings").g("access").g("allBots").is_false()
}

/// A project given as its id or as the project itself.
fn project_of<'a>(state: &'a Value, project: Option<&'a Value>) -> Option<&'a Value> {
    match project {
        Some(Value::String(id)) => find_id(D::of(state).g("projects"), D(Some(&Value::from(id.as_str())))),
        other => other,
    }
}

/// A bot may use a project when access is global, it has all, or the project is listed.
pub fn can_use_project(state: &Value, bot: Option<&Value>, project: Option<&Value>) -> bool {
    let Some(project) = project_of(state, project).filter(|project| D(Some(project)).truthy()) else {
        return false;
    };
    if global_access(state) {
        return true;
    }
    let grant = bot_access(bot);
    let grant = D::of(&grant);
    grant.g("all").is_true() || D::of(project).g("id").0.is_some_and(|id| grant.g("projects").includes(id))
}

/// Why a bot can't use a project, or "" when it can.
pub fn project_refusal(state: &Value, bot: Option<&Value>, project: Option<&Value>) -> String {
    let Some(found) = project_of(state, project).filter(|project| D(Some(project)).truthy()) else {
        return "This project no longer exists.".into();
    };
    if can_use_project(state, bot, Some(found)) {
        return String::new();
    }
    let name = |fallback: &str| {
        let named = D(bot).g("name");
        if named.nullish() { fallback.to_owned() } else { string_of(named) }
    };
    format!(
        "{} doesn't have access to the project “{}”. Grant it on {}'s page under Access, or turn on access for all bots in Settings › Access.",
        name("This bot"),
        string_of(D::of(found).g("name")),
        name("the bot"),
    )
}

/// Refuses with the reason when a bot can't use a project.
pub fn assert_project(state: &Value, bot: Option<&Value>, project: Option<&Value>) -> Result<()> {
    let reason = project_refusal(state, bot, project);
    if !reason.is_empty() {
        refuse!("{reason}");
    }
    Ok(())
}

/// Checks a grant from the app: known projects only.
pub fn access_field(state: &Value, value: Option<&Value>) -> Result<Value> {
    let value = D(value);
    if !value.truthy() || value.obj().is_none() {
        refuse!("Invalid access");
    }
    if !(value.g("all").nullish() || value.g("all").is_true() || value.g("all").is_false()) {
        refuse!("Invalid access");
    }
    let projects = if value.g("projects").nullish() {
        Vec::new()
    } else {
        let Some(list) = value.g("projects").arr().filter(|list| list.len() <= 1000) else {
            refuse!("Invalid projects");
        };
        let known: Vec<&Value> = D::of(state).g("projects").list().iter().map(|project| D::of(project).g("id").0.unwrap_or(&Value::Null)).collect();
        let out = unique(list);
        if out.iter().any(|id| !id.is_string() || !known.contains(&id)) {
            refuse!("Unknown project");
        }
        out
    };
    Ok(json!({ "all": value.g("all").is_true(), "projects": projects }))
}

/// Gives every bot a grant of its own, as the app does when it starts.
pub fn normalize_bots(state: &mut Value) {
    let Some(bots) = state.get_mut("bots").and_then(Value::as_array_mut) else {
        return;
    };
    for bot in bots {
        let grant = bot_access(Some(bot));
        if let Some(fields) = bot.as_object_mut() {
            fields.insert("access".into(), grant);
        }
    }
}

/// Sets a bot's grant from the app. The caller saves, and then asks the inbox to look at access again.
pub fn set_bot_access(state: &mut Value, bot_id: &str, value: Option<&Value>) -> Result<()> {
    let at = D::of(state).g("bots").list().iter().position(|bot| D::of(bot).g("id").is_str(bot_id));
    let Some(at) = at else {
        refuse!("Unknown bot");
    };
    let grant = access_field(state, value)?;
    if let Some(fields) = state["bots"][at].as_object_mut() {
        fields.insert("access".into(), grant);
    }
    Ok(())
}

/// Refuses when any bot answering in a chat can't use the chat's project. `project` is the chat's project, if any.
pub fn assert_chat(state: &Value, project: Option<&Value>, bots: &[&Value]) -> Result<()> {
    let Some(project) = project.filter(|project| D(Some(project)).truthy()) else {
        return Ok(());
    };
    for bot in bots {
        assert_project(state, Some(bot), Some(project))?;
    }
    Ok(())
}

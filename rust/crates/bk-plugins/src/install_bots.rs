//! Which bots an install is for, and the switches that say it. It follows `link/install-bots.mjs`
//! and `link/bot-skills.mjs`.
//!
//! The workspace state is a JSON document. A bot is one of `state.bots`; the defaults for bots made
//! later are `state.newBotOff`. Each function changes the state it is given, as the JavaScript does.

use std::collections::HashSet;

use bk_base::json::{Json, JsonMut, truthy};
use bk_base::{Result, Value, json, refuse};

/// What the wire says about the bots of an install: ids only. Names are resolved on the installing
/// computer by the command line. Gives `"all"` or the ids once each.
pub fn install_bots(state: &Value, selection: &Value) -> Result<Value> {
    if selection.as_str() == Some("all") {
        return Ok(selection.clone());
    }
    let Some(list) = selection.as_array().filter(|list| !list.is_empty() && list.len() <= 200) else {
        refuse!("Choose at least one bot or All bots. Update the app if you don't see that choice.");
    };
    let known: HashSet<&str> = state.list("bots").iter().filter_map(|bot| bot.text("id")).collect();
    let mut ids: Vec<&Value> = Vec::new();
    for id in list {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if ids.iter().any(|id| !id.as_str().is_some_and(|id| !bk_base::js::trim(id).is_empty() && known.contains(id))) {
        refuse!("Choose bots on this computer. A selected bot is no longer available.");
    }
    Ok(Value::Array(ids.into_iter().cloned().collect()))
}

/// Whose switches a function changes.
#[derive(Clone, Copy, Debug)]
pub enum Who<'a> {
    /// A bot of the state, by its id.
    Bot(&'a str),
    /// The defaults for bots made later.
    Defaults,
}

fn target<'a>(state: &'a mut Value, who: Who) -> Option<&'a mut Value> {
    match who {
        Who::Bot(id) => state.fields().get_mut("bots")?.as_array_mut()?.iter_mut().find(|bot| bot.text("id") == Some(id)),
        Who::Defaults => state.fields().get_mut("newBotOff").filter(|defaults| defaults.is_object()),
    }
}

/// The id a switch row names: a bot's own, and nothing for the defaults.
fn id_of<'a>(who: Who<'a>) -> Option<&'a str> {
    match who {
        Who::Bot(id) => Some(id),
        Who::Defaults => None,
    }
}

fn names(value: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in value.as_array().into_iter().flatten().filter_map(Value::as_str) {
        if !out.iter().any(|held| held == item) {
            out.push(item.to_owned());
        }
    }
    out
}

fn source_in(bot: &Value, name: &str) -> &'static str {
    let has = |key: &str, test: &dyn Fn(&Value) -> bool| bot.list(key).iter().any(test);
    if has("learnedSkills", &|skill| skill.text("name") == Some(name) && skill.at("measure").text("status") != Some("retired")) {
        return "learned";
    }
    if bot.at("bundle").list("skills").iter().any(|skill| skill.text("name") == Some(name)) {
        return "template";
    }
    if has("catalogSkills", &|skill| skill.text("name") == Some(name)) {
        return "market";
    }
    "shared"
}

fn skill_source(state: &mut Value, who: Who, name: &str) -> &'static str {
    target(state, who).map_or("shared", |bot| source_in(bot, name))
}

fn hidden_index(state: &Value, who: Who, name: &str, source: &str) -> Option<usize> {
    let rows = state.at("newBotOff").at("hiddenSkillsOff").as_array()?;
    rows.iter().position(|row| match id_of(who) {
        Some(id) => row.text("botId") == Some(id) && row.text("name") == Some(name) && row.text("source") == Some(source),
        None => false,
    })
}

fn set_hidden_off(state: &mut Value, who: Who, name: &str, source: &str, off: bool) {
    let index = hidden_index(state, who, name, source);
    if off && index.is_none() {
        let defaults = state.fields().entry("newBotOff").or_insert_with(|| json!({}));
        let row = json!({ "botId": id_of(who), "name": name, "source": source });
        defaults.list_mut("hiddenSkillsOff").push(row);
    } else if let (false, Some(index)) = (off, index)
        && let Some(rows) = state.fields().get_mut("newBotOff").and_then(|defaults| defaults.fields().get_mut("hiddenSkillsOff")).and_then(Value::as_array_mut)
    {
        rows.remove(index);
    }
}

/// A bot is deleted: its hidden switches go with it.
pub fn forget_bot_switches(state: &mut Value, bot_id: &str) {
    if let Some(rows) = state.fields().get_mut("newBotOff").and_then(|defaults| defaults.fields().get_mut("hiddenSkillsOff")).and_then(Value::as_array_mut) {
        rows.retain(|row| row.text("botId") != Some(bot_id));
    }
}

/// Move the visible switch only after the private copy was successfully changed. `change` changes the bot.
pub fn change_private_skill(state: &mut Value, bot_id: &str, name: &str, change: impl FnOnce(&mut Value)) {
    let who = Who::Bot(bot_id);
    let before = skill_source(state, who, name);
    if let Some(bot) = target(state, who) {
        change(bot);
    }
    let after = skill_source(state, who, name);
    if before != after {
        let mut off = names(target(state, who).map_or(&Value::Null, |bot| &*bot).at("skillsOff"));
        let was_off = off.iter().any(|held| held == name);
        off.retain(|held| held != name);
        set_hidden_off(state, who, name, before, was_off);
        if hidden_index(state, who, name, after).is_some() {
            if !off.iter().any(|held| held == name) {
                off.push(name.to_owned());
            }
            set_hidden_off(state, who, name, after, false);
        }
        if let Some(bot) = target(state, who)
            && (!off.is_empty() || truthy(bot.at("skillsOff")))
        {
            bot.put("skillsOff", json!(off));
        }
    }
    let learned = target(state, who).is_some_and(|bot| bot.list("learnedSkills").iter().any(|skill| skill.text("name") == Some(name)));
    if !learned {
        set_hidden_off(state, who, name, "learned", false);
    }
    let market = target(state, who).is_some_and(|bot| bot.list("catalogSkills").iter().any(|skill| skill.text("name") == Some(name)));
    if !market {
        set_hidden_off(state, who, name, "market", false);
    }
}

/// Whether a bot has the shared skill switched off.
pub fn shared_skill_off(state: &mut Value, who: Who, name: &str) -> bool {
    if skill_source(state, who, name) == "shared" {
        target(state, who).is_some_and(|bot| bot.at("skillsOff").as_array().is_some_and(|off| off.iter().any(|item| item.as_str() == Some(name))))
    } else {
        hidden_index(state, who, name, "shared").is_some()
    }
}

/// An existing shared copy can be granted without changing its other users or its future defaults.
pub fn grant_shared_skill(state: &mut Value, bot_id: &str, name: &str) {
    set_switch(state, Who::Bot(bot_id), "skillsOff", &[name.to_owned()], true);
}

fn set_switch(state: &mut Value, who: Who, field: &str, keys: &[String], on: bool) {
    let mut off = names(target(state, who).map_or(&Value::Null, |bot| &*bot).at(field));
    for key in keys {
        if field == "skillsOff" && skill_source(state, who, key) != "shared" {
            set_hidden_off(state, who, key, "shared", !on);
        } else if on {
            off.retain(|held| held != key);
        } else if !off.iter().any(|held| held == key) {
            off.push(key.clone());
        }
    }
    if let Some(bot) = target(state, who)
        && (!off.is_empty() || truthy(bot.at(field)))
    {
        bot.put(field, json!(off));
    }
}

/// A shared skill is renamed: grants and switches follow it.
pub fn rename_shared_skill(state: &mut Value, original: &str, name: &str) {
    if original == name {
        return;
    }
    if let Some(grants) = state.at("newBotOff").at("allSkills").as_array().cloned() {
        let renamed: Vec<Value> = grants
            .into_iter()
            .filter(|key| key.as_str() != Some(name))
            .map(|key| if key.as_str() == Some(original) { Value::from(name) } else { key })
            .collect();
        if let Some(defaults) = state.fields().get_mut("newBotOff") {
            defaults.put("allSkills", Value::Array(renamed));
        }
    }
    let ids: Vec<String> = state.list("bots").iter().filter_map(|bot| bot.text("id").map(str::to_owned)).collect();
    let mut who: Vec<Option<String>> = ids.into_iter().map(Some).collect();
    if state.has("newBotOff") && truthy(state.at("newBotOff")) {
        who.push(None);
    }
    for one in who {
        let one = match &one {
            Some(id) => Who::Bot(id),
            None => Who::Defaults,
        };
        let off = shared_skill_off(state, one, original);
        set_switch(state, one, "skillsOff", &[original.to_owned()], true);
        set_switch(state, one, "skillsOff", &[name.to_owned()], !off);
    }
}

fn future_grant(defaults: &mut Value, field: &str, keys: &[String], all: bool) {
    let grant = if field == "skillsOff" { "allSkills" } else { "allMcp" };
    let mut allowed = names(defaults.at(grant));
    for key in keys {
        if all {
            if !allowed.contains(key) {
                allowed.push(key.clone());
            }
        } else {
            allowed.retain(|held| held != key);
        }
    }
    if allowed.is_empty() {
        defaults.drop_field(grant);
    } else {
        defaults.put(grant, json!(allowed));
    }
}

/// Write the normal per-bot switches before publishing the install. `bots` is `"all"` or a list of ids.
pub fn assign_install(state: &mut Value, field: &str, keys: &[String], bots: &Value, preserve_selected: bool) {
    if keys.is_empty() {
        return;
    }
    let selected: Option<Vec<&str>> =
        if bots.as_str() == Some("all") { None } else { Some(bots.as_array().into_iter().flatten().filter_map(Value::as_str).collect()) };
    let ids: Vec<String> = state.list("bots").iter().filter_map(|bot| bot.text("id").map(str::to_owned)).collect();
    for id in &ids {
        let on = selected.as_ref().is_none_or(|selected| selected.contains(&id.as_str()));
        if !on || !preserve_selected {
            set_switch(state, Who::Bot(id), field, keys, on);
        }
    }
    if !state.at("newBotOff").is_object() {
        state.put("newBotOff", json!({}));
    }
    set_switch(state, Who::Defaults, field, keys, selected.is_none());
    if let Some(defaults) = target(state, Who::Defaults) {
        future_grant(defaults, field, keys, bots.as_str() == Some("all"));
    }
}

/// An install is undone: every switch for these keys is back to on, and the grants for future bots go.
pub fn forget_install(state: &mut Value, field: &str, keys: &[String]) {
    if keys.is_empty() {
        return;
    }
    let ids: Vec<String> = state.list("bots").iter().filter_map(|bot| bot.text("id").map(str::to_owned)).collect();
    for id in &ids {
        set_switch(state, Who::Bot(id), field, keys, true);
    }
    if !state.has("newBotOff") || !truthy(state.at("newBotOff")) {
        return;
    }
    set_switch(state, Who::Defaults, field, keys, true);
    if let Some(defaults) = target(state, Who::Defaults) {
        future_grant(defaults, field, keys, false);
    }
}

/// What a new bot gets of the installed skills and servers: only what was granted to all bots.
pub fn apply_install_defaults(state: &mut Value, bot_ids: &[String], skills: &[Value]) {
    let defaults = state.at("newBotOff").clone();
    let all_skills = names(defaults.at("allSkills"));
    let all_mcp = names(defaults.at("allMcp"));
    let mut skills_off = names(defaults.at("skillsOff"));
    for skill in skills {
        if truthy(skill.at("command")) || skill.text("origin") == Some("built-in") {
            continue;
        }
        // Earlier hosts recorded explicit folder selections, including All bots.
        let all = match skill.text("folderId").filter(|id| !id.is_empty()) {
            Some(id) => defaults.at("folders").at(id).at("bots").as_str() == Some("all"),
            None => skill.text("name").is_some_and(|name| all_skills.iter().any(|held| held == name)),
        };
        if !all
            && let Some(name) = skill.text("name")
            && !skills_off.iter().any(|held| held == name)
        {
            skills_off.push(name.to_owned());
        }
    }
    let mut mcp_off = names(defaults.at("mcpOff"));
    for server in state.list("mcpServers").to_vec() {
        if let Some(id) = server.text("id")
            && !all_mcp.iter().any(|held| held == id)
            && !mcp_off.iter().any(|held| held == id)
        {
            mcp_off.push(id.to_owned());
        }
    }
    for id in bot_ids {
        set_switch(state, Who::Bot(id), "skillsOff", &skills_off, false);
        set_switch(state, Who::Bot(id), "mcpOff", &mcp_off, false);
    }
}

/// `{ name, description, ...rest }`: a field the skill does not have is left out, as `undefined` is.
fn row(skill: &Value, rest: Value) -> Value {
    let mut out = bk_base::Map::new();
    for key in ["name", "description"] {
        if let Some(value) = skill.get(key) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    if let Value::Object(more) = rest {
        out.extend(more);
    }
    Value::Object(out)
}

/// The skills a bot has, in the order a session takes them: learned, template, private market
/// installs, then shared skills. `disabled` names shared skills switched off for everyone.
pub fn bot_skill_rows(shared: &[Value], bot: &Value, disabled: &[String]) -> Vec<Value> {
    let learned: Vec<Value> = bot
        .list("learnedSkills")
        .iter()
        .filter(|skill| skill.is_object() && skill.at("measure").text("status") != Some("retired"))
        .map(|skill| row(skill, json!({ "enabled": true, "shared": null, "learned": true })))
        .collect();
    let learned_names: Vec<String> = learned.iter().filter_map(|skill| skill.text("name").map(str::to_owned)).collect();
    let bundled: Vec<Value> = bot
        .at("bundle")
        .list("skills")
        .iter()
        .filter(|skill| !learned_names.iter().any(|name| name == skill.text("name").unwrap_or_default()))
        .map(|skill| row(skill, json!({ "enabled": true, "shared": null })))
        .collect();
    let mut own: Vec<String> = learned_names.clone();
    own.extend(bundled.iter().filter_map(|skill| skill.text("name").map(str::to_owned)));
    let market: Vec<Value> = bot
        .list("catalogSkills")
        .iter()
        .filter(|skill| !own.iter().any(|name| name == skill.text("name").unwrap_or_default()))
        .map(|skill| row(skill, json!({ "enabled": true, "shared": null, "market": true })))
        .collect();
    own.extend(market.iter().filter_map(|skill| skill.text("name").map(str::to_owned)));
    let shared_rows: Vec<Value> = shared
        .iter()
        .filter(|skill| !truthy(skill.at("command")) && !own.iter().any(|name| name == skill.text("name").unwrap_or_default()))
        .map(|skill| {
            let off = skill.no("enabled") || disabled.iter().any(|name| Some(name.as_str()) == skill.text("name"));
            row(skill, json!({ "enabled": !off, "shared": skill }))
        })
        .collect();
    learned.into_iter().chain(bundled).chain(market).chain(shared_rows).collect()
}

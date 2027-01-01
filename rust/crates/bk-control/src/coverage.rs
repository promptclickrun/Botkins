//! What a call that changes something writes in the log, and the lists of calls that don't.
//! Follows `desktop/desktop/terminal/coverage.mjs`.
//!
//! A change made through the socket leaves one line: which call and which thing (a bot, a device, a
//! setting's name), never a value. So when a bot changed its own tools from its shell, a person can
//! see it afterwards. [`CHANGES`] says where each call keeps the name of its thing.
//!
//! `link.device.enrollment` needs a person at the app. Only that paired desktop can enroll
//! itself, so it has no control socket method. Link logs its changes in `bk_team::team_events`.

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{Value, js, json, json::truthy};

/// How a call that changes something names its thing, from what it was given (`args`) and what it
/// answered (`value`, nothing when it failed).
#[derive(Clone, Copy)]
pub enum Spec {
    /// Nothing: the call has no thing to name.
    Null,
    /// The argument at this place.
    Arg(usize),
    /// A field of the argument: `args?.[i]?.field`.
    ArgField(usize, &'static str),
    /// A field of the answer: `value?.a?.b`.
    Val(&'static [&'static str]),
    /// The answer's field, else the argument: `value?.a ?? args?.[i]`.
    ValOr(&'static [&'static str], usize),
    /// The answer's field, else a field of the argument: `value?.a ?? args?.[i]?.f`.
    ValOrField(&'static [&'static str], usize, &'static str),
    /// A rule of its own.
    F(fn(&[Value], Option<&Value>) -> Option<Value>),
}

use Spec::{Arg, ArgField, F, Null, Val, ValOr, ValOrField};

static NOTHING: Value = Value::Null;

/// `args?.[i]`.
fn arg(args: &[Value], index: usize) -> &Value {
    args.get(index).unwrap_or(&NOTHING)
}

/// `value?.a?.b`.
fn dig<'a>(value: &'a Value, path: &[&str]) -> &'a Value {
    path.iter().fold(value, |at, key| at.get(key).unwrap_or(&NOTHING))
}

/// `a ?? b`.
fn either<'a>(first: &'a Value, second: &'a Value) -> &'a Value {
    if first.is_null() { second } else { first }
}

fn answer(value: Option<&Value>) -> &Value {
    value.unwrap_or(&NOTHING)
}

fn text(value: &str) -> Option<Value> {
    Some(json!(value))
}

/// What `"" + value` writes, which is what a line holds of a value that isn't text.
fn written(value: &Value) -> String {
    match value {
        Value::Null => "undefined".into(),
        other => js::string(other),
    }
}

/// A short name that is safe to write in a log: an id or a name, one line, no more than 80
/// characters. Anything else is left out (`thingForLog`).
pub fn thing_for_log(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    let long = js::len(text);
    ((1..=80).contains(&long) && !has_unplain(text)).then(|| text.to_owned())
}

/// Control characters (U+0000 to U+001F, U+007F to U+009F) and the marks that turn text around
/// (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069): what can break a line of output.
pub fn has_unplain(text: &str) -> bool {
    text.chars().any(
        |c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'),
    )
}

fn is_thing(value: &Value) -> bool {
    thing_for_log(value).is_some()
}

/// A few names for one line of the log: the first ones, then how many more.
fn some(names: &Value) -> Option<Value> {
    let items = names.as_array().filter(|items| !items.is_empty())?;
    let first: Vec<String> = items.iter().take(4).map(|item| if item.is_null() { String::new() } else { js::string(item) }).collect();
    let mut line = js::head(&first.join(", "), 60).to_owned();
    if items.len() > 4 {
        line.push_str(&format!(" and {} more", items.len() - 4));
    }
    Some(json!(line))
}

fn some_texts(names: Vec<String>) -> Option<Value> {
    some(&Value::Array(names.into_iter().map(Value::String).collect()))
}

/// A name with the level it was given, for one line: `Launch (link)`. A name that cannot be in a
/// line leaves the level alone.
fn level_of(name: &Value, level: &Value) -> Option<Value> {
    if truthy(level) {
        // `name.length <= 80 - level.length - 3`: a level without a length makes NaN, and nothing fits.
        let room = match level {
            Value::String(level) => js::len(level) as f64,
            Value::Array(items) => items.len() as f64,
            Value::Object(fields) => fields.get("length").map_or(f64::NAN, js::to_number),
            _ => f64::NAN,
        };
        let fits = match name.as_str() {
            Some(name) if is_thing(&json!(name)) => js::len(name) as f64 <= 80.0 - room - 3.0,
            _ => false,
        };
        return if fits { Some(json!(format!("{} ({})", written(name), written(level)))) } else { Some(json!(format!("({})", written(level)))) };
    }
    thing_for_log(name).map(Value::String)
}

/// A routine's name with how often it runs: `Check (each 5 minutes)`.
fn with_rate(name: &Value, minutes: &Value) -> Option<Value> {
    let rate = format!("(each {})", if minutes == &json!(1) { "minute".to_owned() } else { format!("{} minutes", written(minutes)) });
    let fits = name.as_str().is_some_and(|text| is_thing(name) && js::len(text) + js::len(&rate) < 80);
    Some(json!(if fits { format!("{} {rate}", written(name)) } else { rate }))
}

/// The preference switches that give bots more room, and the new value as one of a few fixed words.
fn fixed_word(key: &Value, value: &Value) -> Option<Value> {
    let key = key.as_str()?;
    let on_off = |value: &Value| value.as_bool().map(|on| if on { "on" } else { "off" });
    let word = match key {
        "approval" => value.as_str().filter(|word| ["ask", "read", "assisted", "all"].contains(word)),
        "access.allBots" | "teamwork" | "background.runAtStartup" | "proactive.enabled" => on_off(value),
        _ => None,
    }?;
    Some(json!(format!("{key} to {word}")))
}

const AUTO: &[(&str, Spec)] = &[
    ("stop", Null),
    ("identity.set", Null),
    ("identity.clear", Null),
    ("pair.start", Null),
    ("pair.cancel", Null),
    ("devices.rename", Arg(0)),
    ("devices.setPerson", Arg(0)),
    ("devices.remove", Arg(0)),
    ("alarms.create", Null),
    ("alarms.cancel", Null),
    ("gadgets.add", Val(&["name"])),
    ("gadgets.set", Val(&["name"])),
    ("gadgets.wifi", Val(&["name"])),
    ("gadgets.restart", Val(&["name"])),
    ("bots.add", ArgField(0, "name")),
    ("bots.edit", Arg(0)),
    ("bots.remove", Arg(0)),
    ("people.forget", Arg(0)),
    ("providers.enable", Arg(0)),
    ("providers.login", Arg(0)),
    ("providers.logout", Arg(0)),
    ("providers.set", Arg(0)),
    ("models.default", Null),
    ("models.routines", Null),
    ("models.subagents", Null),
    ("models.computerUse", Null),
    ("models.avatar", Null),
    ("models.decision", Null),
    ("models.router", Null),
    ("models.compaction", Null),
    ("models.upkeep", Null),
    ("models.holds.clear", Null),
    ("models.chat", Arg(0)),
    ("chat.main", Val(&["chatId"])),
    ("routines.run", Arg(0)),
    ("routines.pause", Arg(0)),
    ("routines.resume", Arg(0)),
    ("plugins.addMarketplace", Null),
    ("plugins.removeMarketplace", Arg(0)),
    ("market.templateInstall", Val(&["botId"])),
    ("market.recipeInstall", Val(&["id"])),
    ("market.recipeUninstall", Arg(0)),
    ("hooks.create", ValOrField(&["name"], 0, "name")),
    ("hooks.update", ValOr(&["name"], 0)),
    ("hooks.remove", ValOr(&["name"], 0)),
    ("hooks.test", ValOr(&["name"], 0)),
    ("mcpCatalog.add", Arg(0)),
    ("mcpCatalog.addMail", Val(&["serverId"])),
    ("mcpCatalog.removeAccount", Arg(0)),
    ("piPackages.setEnabled", Arg(0)),
    ("piPackages.remove", Arg(0)),
    ("plugins.install", Arg(0)),
    ("plugins.update", Arg(0)),
    ("plugins.setEnabled", Arg(0)),
    ("plugins.setBots", Arg(0)),
    ("plugins.configure", Arg(0)),
    ("plugins.addFolder", Null),
    ("plugins.uninstall", Arg(0)),
    ("plugins.signOut", Arg(0)),
    ("config.set", Arg(0)),
    ("config.replace", Null),
    ("relay.set", Null),
    ("relay.reset", Null),
    ("update.install", Null),
    ("update.back", Null),
    ("tools.add", ArgField(0, "name")),
    ("tools.edit", ValOr(&["name"], 0)),
    ("tools.remove", ValOr(&["name"], 0)),
    ("tools.enable", ValOr(&["name"], 0)),
    ("tools.test", ValOr(&["name"], 0)),
    ("tools.signOut", ValOr(&["name"], 0)),
    ("skills.save", ArgField(0, "name")),
    ("skills.saveScript", ArgField(0, "name")),
    ("skills.remove", Arg(0)),
    ("skills.enable", Arg(0)),
    ("skills.addFolder", Arg(0)),
    ("skills.removeFolder", ValOr(&["path"], 0)),
    ("bots.tools.set", Arg(0)),
    ("bots.toolPolicy.set", Arg(0)),
    ("bots.access.set", Arg(0)),
    ("bots.duplicate", ValOr(&["name"], 0)),
    ("bots.reloadTools", ValOr(&["name"], 0)),
    ("bots.order", Null),
    ("bots.primary", ValOr(&["name"], 0)),
    ("bots.flags.set", ValOr(&["name"], 0)),
    ("bots.proactive.set", ValOr(&["name"], 0)),
    ("bots.proactive.act", ValOr(&["name"], 0)),
    ("bots.memory.set", ValOr(&["name"], 0)),
    ("bots.memory.share", ValOr(&["name"], 0)),
    ("bots.voiceContext.rebuild", ValOr(&["name"], 0)),
    ("bots.learning.set", ValOr(&["name"], 0)),
    ("bots.sections.add", ValOr(&["name"], 0)),
    ("bots.sections.rename", ValOr(&["name"], 0)),
    ("bots.sections.move", Arg(0)),
    ("bots.sections.remove", ValOr(&["name"], 0)),
    ("bots.importFile", Val(&["name"])),
    ("templates.save", ValOr(&["name"], 0)),
    ("templates.rename", ValOr(&["name"], 0)),
    ("templates.remove", ValOr(&["name"], 0)),
    ("templates.export", Val(&["name"])),
    ("templates.import", Val(&["name"])),
    ("templates.use", Val(&["name"])),
    ("chats.rename", Val(&["id"])),
    ("chats.goal", Val(&["id"])),
    ("chats.regenerateTitle", Val(&["id"])),
    ("chats.delete", Val(&["id"])),
    ("chats.react", Val(&["id"])),
    ("chats.card", Val(&["id"])),
    ("chats.reset", Val(&["id"])),
    ("chats.switchFork", Val(&["id"])),
    ("chats.fork", Val(&["from"])),
    ("chats.compact", Val(&["id"])),
    ("chats.flags", Val(&["id"])),
    ("chats.channel.create", Val(&["id"])),
    ("chats.channel.edit", Val(&["id"])),
    ("chats.group", Val(&["id"])),
    ("chats.retry", Val(&["id"])),
    ("chats.unqueue", Val(&["id"])),
    ("chats.sendNow", Val(&["id"])),
    ("chats.stop", Val(&["id"])),
    ("chats.stopHelper", Val(&["id"])),
    ("workers.stop", Val(&["id"])),
    ("workers.message", Val(&["id"])),
    ("chats.sections.add", Val(&["name"])),
    ("chats.sections.rename", Val(&["id"])),
    ("chats.sections.delete", Val(&["id"])),
    ("chats.sections.order", Null),
    ("chats.sections.set", Val(&["id"])),
    ("routines.remove", ValOr(&["name"], 0)),
    ("workflows.add", ValOrField(&["name"], 0, "name")),
    ("workflows.edit", ValOr(&["name"], 0)),
    ("workflows.remove", ValOr(&["name"], 0)),
    ("workflows.pause", ValOr(&["name"], 0)),
    ("workflows.resume", ValOr(&["name"], 0)),
    ("workflows.run", ValOr(&["workflowId"], 0)),
    ("workflows.replay", ValOr(&["workflowId"], 0)),
    ("workflows.approve", ValOr(&["id"], 0)),
    ("workflows.cancel", ValOr(&["id"], 0)),
    ("workflows.webhook", ValOr(&["name"], 0)),
    ("projects.add", ValOrField(&["name"], 0, "name")),
    ("projects.rename", ValOr(&["name"], 0)),
    ("projects.folder", ValOr(&["id"], 0)),
    ("projects.clone", Val(&["id"])),
    ("projects.edit", ValOr(&["name"], 0)),
    ("projects.remove", ValOr(&["name"], 0)),
    ("projects.addArtifact", ValOr(&["project", "name"], 0)),
    ("projects.removeArtifact", ValOr(&["project", "name"], 0)),
    ("projects.commit", ValOr(&["name"], 0)),
    ("projects.talk", ValOr(&["project", "name"], 0)),
    ("projects.threadStart", ValOr(&["project", "name"], 0)),
    ("jobs.allowSetup", ValOr(&["project", "name"], 0)),
    ("jobs.start", ValOr(&["project", "name"], 0)),
    ("jobs.bringIn", Val(&["job", "id"])),
    ("jobs.catchUp", Val(&["job", "id"])),
    ("jobs.remove", Val(&["job", "id"])),
    ("jobs.startAnyway", Val(&["job", "id"])),
    ("todos.add", ValOr(&["project", "name"], 0)),
    ("todos.edit", ValOr(&["project", "name"], 0)),
    ("todos.move", ValOr(&["project", "name"], 0)),
    ("todos.remove", ValOr(&["project", "name"], 0)),
    ("tasks.add", ValOrField(&["title"], 0, "title")),
    ("tasks.edit", ValOr(&["title"], 0)),
    ("tasks.move", ValOr(&["title"], 0)),
    ("tasks.review", ValOr(&["title"], 0)),
    ("tasks.interject", ValOr(&["title"], 0)),
    ("tasks.filterSave", ValOrField(&["name"], 0, "name")),
    ("tasks.filterRename", ValOr(&["name"], 0)),
    ("tasks.filterRemove", ValOr(&["name"], 0)),
    ("tasks.stage", ValOr(&["title"], 0)),
    ("tasks.gate", ValOr(&["title"], 0)),
    ("tasks.pipeline", ValOr(&["title"], 0)),
    ("workflows.pipelineSave", ValOrField(&["name"], 0, "name")),
    ("workflows.pipelineDelete", Arg(0)),
    ("tasks.start", ValOr(&["title"], 0)),
    ("tasks.remove", ValOr(&["title"], 0)),
    ("notes.remove", ValOr(&["removed"], 0)),
    ("notes.resolve", ValOr(&["id"], 0)),
    ("wiki.add", ValOrField(&["path"], 0, "title")),
    ("wiki.addFolder", ValOrField(&["path"], 0, "name")),
    ("wiki.save", ValOr(&["path"], 0)),
    ("wiki.move", ValOr(&["from"], 0)),
    ("wiki.remove", ValOr(&["removed"], 0)),
    ("wiki.restore", ValOr(&["path"], 0)),
    ("cache.clear", Null),
    ("browser.clearProfile", Null),
    ("credentials.save", ValOrField(&["name"], 0, "name")),
    ("credentials.edit", ValOr(&["name"], 0)),
    ("credentials.remove", ValOr(&["name"], 0)),
    ("credentials.revokeGrant", ValOr(&["revoked"], 0)),
    ("credentials.vaultRemove", ValOr(&["name"], 0)),
    ("credentials.managerLock", ValOr(&["id"], 0)),
    ("payments.connectStart", Null),
    ("payments.acpConnect", Null),
    ("payments.acpDisconnect", Null),
    ("payments.connectPoll", Null),
    ("payments.connectCancel", Null),
    ("payments.disconnect", Null),
    ("payments.cancel", Arg(0)),
    ("payments.setPolicy", Arg(0)),
    ("providers.install", Arg(0)),
    ("providers.command", Arg(0)),
    ("providers.update", Arg(0)),
    ("voice.models.install", Arg(0)),
    ("voice.models.cancel", Arg(0)),
    ("voice.models.remove", Arg(0)),
    ("images.retry", Arg(0)),
    ("space.add", ValOr(&["name"], 0)),
    ("space.rename", ValOr(&["name"], 0)),
    ("space.remove", ValOr(&["name"], 0)),
    ("space.project", ValOr(&["name"], 0)),
    ("space.ask", ValOr(&["space", "name"], 0)),
    ("panel.new", ValOrField(&["space", "name"], 0, "space")),
    ("panel.ask", Val(&["panel", "id"])),
    ("panel.remove", Val(&["removed"])),
    ("panel.move", Val(&["id"])),
    ("panel.project", Val(&["id"])),
    ("panel.refresh", Val(&["id"])),
    ("panel.routine.pause", Val(&["id"])),
    ("panel.routine.remove", Val(&["id"])),
    ("panel.state", Val(&["panel", "id"])),
    ("panel.note", Val(&["panel", "id"])),
    ("panel.noteRemove", Val(&["panel", "id"])),
    ("panel.dbExec", Val(&["panel", "id"])),
    ("sharing.order", Null),
    ("sharing.pin", ValOr(&["name"], 0)),
    ("sharing.notify", ValOr(&["name"], 0)),
    ("team.rename", Null),
    ("team.saveRole", Val(&["id"])),
    ("team.removeRole", Val(&["id"])),
    ("team.saveGroup", Val(&["id"])),
    ("team.removeGroup", Val(&["id"])),
    ("team.invite", Val(&["id"])),
    ("team.revokeInvite", Val(&["id"])),
    ("team.deny", Val(&["id"])),
    ("team.moveMember", Val(&["id"])),
    ("team.renameMember", Val(&["id"])),
    ("team.setDeviceEnrollment", Val(&["id"])),
    ("team.removeMember", Val(&["id"])),
    ("team.external.invite", Val(&["invitation", "id"])),
    ("team.external.inviteRevoke", ValOr(&["id"], 0)),
    ("team.external.setRole", Val(&["principal", "id"])),
    ("team.external.setOverrides", Val(&["principal", "id"])),
    ("team.external.setSetup", Val(&["principal", "id"])),
    ("team.external.revoke", Val(&["id"])),
    ("team.external.rolesSave", Val(&["role", "id"])),
    ("team.external.rolesDelete", Val(&["id"])),
    ("team.external.credentialIssue", Val(&["credentialId"])),
    ("team.external.credentialRotate", Val(&["credentialId"])),
    ("team.external.credentialRevoke", ValOr(&["id"], 0)),
    ("apps.remove", ValOr(&["slug"], 0)),
    ("profile.start", Null),
    ("profile.finish", Null),
    ("profile.refresh", Null),
    ("profile.optOut", Null),
    ("profile.signOut", Null),
    ("profile.approve", Arg(0)),
    ("profile.revoke", Arg(0)),
    ("profile.connect", Arg(0)),
    ("profile.update", Null),
    ("profile.disconnect", Null),
    ("profile.reconnect", Null),
    ("profile.deleteAccount", Null),
    ("profile.markMigrationPrompted", Null),
    ("node.setup", ValOr(&["name"], 0)),
    ("node.rename", ValOr(&["name"], 0)),
    ("node.disconnect", Null),
    ("channels.update", ValOr(&["label"], 0)),
    ("channels.remove", ValOr(&["id"], 0)),
    ("channels.bind", ValOr(&["label"], 0)),
    ("channels.policy", ValOr(&["label"], 0)),
    ("channels.pause", ValOr(&["label"], 0)),
    ("channels.resume", ValOr(&["label"], 0)),
    ("github.refresh", Null),
];

fn say(value: &Value, tail: &str) -> Option<Value> {
    Some(json!(format!("{}{tail}", written(value))))
}

fn safe_integer(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
}

fn pair(left: &Value, right: &Value) -> Option<Value> {
    Some(json!(format!("{} {}", written(left), written(right))))
}

/// `name && arg ? name + " " + arg : (name ?? first ?? null)`: the bot's memory and its files.
fn bot_and_entry(args: &[Value], value: Option<&Value>) -> Option<Value> {
    let name = dig(answer(value), &["name"]);
    if truthy(name) && truthy(arg(args, 1)) {
        return pair(name, arg(args, 1));
    }
    Some(either(name, arg(args, 0)).clone())
}

fn each_minutes(args: &[Value], value: Option<&Value>, own: impl Fn(&Value, &[Value]) -> Value) -> Option<Value> {
    let value = answer(value);
    let minutes = dig(value, &["fastMinutes"]);
    if truthy(minutes) { with_rate(dig(value, &["name"]), minutes) } else { Some(own(value, args)) }
}

fn panel_rate(value: &Value) -> Option<Value> {
    let id = dig(value, &["id"]);
    if !truthy(id) {
        return None;
    }
    let minutes = dig(value, &["routine", "fastMinutes"]);
    let rate = if truthy(minutes) {
        format!(" (each {})", if minutes == &json!(1) { "minute".to_owned() } else { format!("{} minutes", written(minutes)) })
    } else {
        String::new()
    };
    say(id, &rate)
}

pub(crate) fn keys_of(value: &Value) -> Vec<String> {
    match value {
        Value::Object(fields) => fields.keys().cloned().collect(),
        Value::Array(items) => (0..items.len()).map(|index| index.to_string()).collect(),
        // A string's keys are the places of its characters.
        Value::String(text) => (0..js::len(text)).map(|index| index.to_string()).collect(),
        _ => Vec::new(),
    }
}

/// `[...value]`: what a list or a text is made of. Anything else cannot be spread, and nothing in the host gives one.
pub(crate) fn spread(value: &Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items.clone(),
        Value::String(text) => text.chars().map(|character| json!(character.to_string())).collect(),
        _ => Vec::new(),
    }
}

/// `value?.[0]`: the first of a list, or the first character of a text.
fn first_of(value: &Value) -> Option<Value> {
    match value {
        Value::Array(items) => items.first().cloned(),
        Value::String(text) => (!text.is_empty()).then(|| json!(js::head(text, 1))),
        _ => None,
    }
}

fn names_of(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().map(js::string).collect()).unwrap_or_default()
}

fn address_names(value: &Value) -> Vec<String> {
    names_of(value).into_iter().map(|name| format!("{name} address")).collect()
}

fn one_of(list: &[&str], value: &Value) -> bool {
    value.as_str().is_some_and(|text| list.contains(&text))
}

fn joined(value: &Value) -> Option<Value> {
    let items = value.as_array()?;
    Some(json!(items.iter().map(|item| if item.is_null() { String::new() } else { js::string(item) }).collect::<Vec<_>>().join(", ")))
}

/// The call's own rules, for the calls that name their thing in a way of their own.
const RULES: &[(&str, Spec)] = &[
    // The channel and what was done to it.
    ("chats.channel.work", F(|a, _| Some(json!([arg(a, 0), arg(a, 1)].map(|part| if part.is_null() { String::new() } else { js::string(part) }).join(" "))))),
    ("feedback.send", F(|_, v| safe_integer(dig(answer(v), &["number"])).map(|number| json!(format!("issue {}", js::number(number)))))),
    ("telemetry.set", F(|_, v| text(if truthy(dig(answer(v), &["enabled"])) { "on" } else { "off" }))),
    (
        "chat.respond",
        F(|_, v| {
            let value = answer(v);
            let (chat, kind, answered) = (dig(value, &["chatId"]), dig(value, &["kind"]), dig(value, &["answered"]));
            if truthy(chat) && one_of(&["permission", "secure", "question", "form"], kind) && one_of(&["yes", "no"], answered) {
                return Some(json!(format!("{} {} {}", written(chat), written(kind), written(answered))));
            }
            Some(chat.clone())
        }),
    ),
    ("people.save", Val(&["slug"])),
    ("people.merge", Val(&["targetSlug"])),
    ("people.delete", Arg(1)),
    ("providers.resetCredit", F(|a, v| Some(either(dig(answer(v), &["provider"]), either(arg(a, 0), &json!("codex"))).clone()))),
    ("models.speed", F(|a, _| Some(either(arg(a, 1), arg(a, 0)).clone()))),
    ("models.backup", Arg(2)),
    ("skills.upload", F(|_, v| joined(dig(answer(v), &["added"])))),
    ("market.skillInstall", F(|_, v| first_of(dig(answer(v), &["added"])))),
    ("market.packInstall", F(|_, v| joined(dig(answer(v), &["added"])))),
    (
        "hooks.setEnabled",
        F(|a, v| {
            let name = either(dig(answer(v), &["name"]), arg(a, 0));
            if !truthy(name) {
                return Some(name.clone());
            }
            say(name, if arg(a, 1) == &json!(true) { " on" } else { " off" })
        }),
    ),
    ("market.hookInstall", F(|_, v| Some(either(dig(answer(v), &["source", "listing"]), dig(answer(v), &["name"])).clone()))),
    (
        "tools.backgroundSync",
        F(|a, v| {
            let value = answer(v);
            let setting = dig(value, &["setting"]);
            let level = if one_of(&["allow", "deny"], setting) { setting } else { &NOTHING };
            level_of(either(dig(value, &["id"]), dig(arg(a, 0), &["id"])), level)
        }),
    ),
    ("tools.recordTypes", F(|a, v| level_of(either(dig(answer(v), &["id"]), dig(arg(a, 0), &["id"])), &NOTHING))),
    ("tools.import", F(|_, v| some(dig(answer(v), &["added"])))),
    ("tools.forgetApprovals", F(|a, _| Some(either(arg(a, 0), &json!("every chat")).clone()))),
    ("bots.memory.forget", F(bot_and_entry)),
    ("bots.memory.undoForget", F(bot_and_entry)),
    ("bots.memory.import.cancel", F(bot_and_entry)),
    (
        "bots.profile.set",
        F(|a, v| {
            let value = answer(v);
            let (name, file) = (dig(value, &["name"]), dig(value, &["file"]));
            if truthy(name) && truthy(file) { pair(name, file) } else { Some(arg(a, 0).clone()) }
        }),
    ),
    (
        "learning.set",
        F(|a, _| {
            let given = arg(a, 0);
            text(if truthy(dig(given, &["agent"])) {
                "agent"
            } else if given.get("showUpdates").is_some() {
                "updates"
            } else {
                "learn"
            })
        }),
    ),
    ("bots.upkeep.undo", Arg(0)),
    ("bots.upkeep.stop", F(|a, v| Some(either(dig(answer(v), &["name"]), either(arg(a, 0), &json!("all"))).clone()))),
    (
        "bots.import",
        F(|_, v| {
            let added = dig(answer(v), &["added"]).as_array()?;
            some(&Value::Array(added.iter().map(|bot| dig(bot, &["name"]).clone()).collect()))
        }),
    ),
    ("chats.read", F(|_, v| some(dig(answer(v), &["ids"])))),
    (
        "chats.project",
        F(|_, v| {
            let value = answer(v);
            let id = dig(value, &["id"]);
            if !truthy(id) {
                return None;
            }
            let mode = dig(value, &["mode"]);
            Some(json!(format!("{} ({})", written(id), if mode.is_null() { "default".to_owned() } else { written(mode) })))
        }),
    ),
    ("routines.add", F(|a, v| each_minutes(a, v, |value, a| either(dig(value, &["name"]), dig(arg(a, 0), &["name"])).clone()))),
    ("routines.edit", F(|a, v| each_minutes(a, v, |value, a| either(dig(value, &["name"]), arg(a, 0)).clone()))),
    ("routines.duplicate", F(|a, v| each_minutes(a, v, |value, a| either(dig(value, &["name"]), arg(a, 0)).clone()))),
    (
        "routines.schedule",
        F(|a, v| {
            let value = answer(v);
            let chat = either(dig(value, &["chat"]), arg(a, 0));
            let action = dig(value, &["action"]);
            if one_of(&["pause", "resume", "delete"], action) { level_of(chat, action) } else { Some(chat.clone()) }
        }),
    ),
    (
        "workflows.retry",
        F(|a, v| {
            let id = either(dig(answer(v), &["id"]), arg(a, 0));
            if dig(arg(a, 2), &["allowUncertainRetry"]) != &json!(true) {
                return Some(id.clone());
            }
            let fits = is_thing(id) && js::len(&js::string(id)) <= 61;
            Some(json!(if fits { format!("{} (allow-uncertain)", written(id)) } else { "(allow-uncertain)".to_owned() }))
        }),
    ),
    ("workflows.import", F(|_, v| Some(either(dig(answer(v), &["workflow", "name"]), &json!("imported")).clone()))),
    (
        "projects.chat",
        F(|a, v| {
            let name = either(dig(answer(v), &["project", "name"]), arg(a, 0));
            let mode = match v {
                Some(value) if truthy(value) => dig(value, &["mode"]),
                _ => dig(arg(a, 1), &["mode"]),
            };
            if mode != &json!("yolo") {
                return Some(name.clone());
            }
            let fits = name.as_str().is_some_and(|text| is_thing(name) && js::len(text) <= 73);
            Some(json!(if fits { format!("{} (yolo)", written(name)) } else { "(yolo)".to_owned() }))
        }),
    ),
    ("projects.coordinator", F(|a, v| truthy(arg(a, 1)).then(|| either(dig(answer(v), &["project", "name"]), arg(a, 0)).clone()))),
    ("projects.brief", F(|a, v| truthy(arg(a, 1)).then(|| either(dig(answer(v), &["project", "name"]), arg(a, 0)).clone()))),
    ("projects.pipeline", F(|a, v| a.get(1).map(|_| either(dig(answer(v), &["project", "name"]), arg(a, 0)).clone()))),
    ("projects.shipBypass", F(|a, v| a.get(1).map(|_| either(dig(answer(v), &["project", "name"]), arg(a, 0)).clone()))),
    ("notes.add", Val(&["id"])),
    (
        "wiki.export",
        F(|a, _| {
            let options = arg(a, 0);
            if dig(options, &["scope"]) == &json!("all") { text("all pages") } else { Some(dig(options, &["page"]).clone()) }
        }),
    ),
    ("usage.prices.set", F(|a, _| thing_for_log(arg(a, 0)).map(Value::String))),
    ("usage.prices.unset", F(|a, _| thing_for_log(arg(a, 0)).map(Value::String))),
    (
        "preferences.set",
        F(|a, v| {
            let value = answer(v);
            if let Some(word) = fixed_word(dig(value, &["key"]), dig(value, &["value"])) {
                return Some(word);
            }
            if !dig(value, &["key"]).is_null() {
                return Some(dig(value, &["key"]).clone());
            }
            let first = arg(a, 0);
            first.as_str().filter(|key| is_preference_name(key)).map(|_| first.clone())
        }),
    ),
    (
        "workspace.prune",
        F(|a, v| match v {
            Some(value) if truthy(value) => {
                if truthy(dig(value, &["dryRun"])) {
                    text("dry-run")
                } else {
                    Some(json!(format!("{} ({} runs)", written(dig(value, &["mode"])), written(dig(value, &["affectedCount"])))))
                }
            }
            _ => {
                let options = arg(a, 0);
                if truthy(dig(options, &["dryRun"])) { text("dry-run") } else { Some(dig(options, &["mode"]).clone()) }
            }
        }),
    ),
    (
        "macTools.set",
        F(|a, v| {
            let value = answer(v);
            let tool = dig(value, &["tool"]);
            let level = tool.as_str().map_or(&NOTHING, |name| dig(value, &["levels", name]));
            if one_of(&["imessage", "mail"], tool) && one_of(&["off", "read", "interact"], level) {
                return Some(json!(format!("{} to {}", written(tool), written(level))));
            }
            if !tool.is_null() {
                return Some(tool.clone());
            }
            Some(if one_of(&["imessage", "mail"], arg(a, 0)) { arg(a, 0).clone() } else { Value::Null })
        }),
    ),
    ("credentials.vaultReset", F(|_, v| (dig(answer(v), &["reset"]) == &json!(true)).then(|| json!("the vault was reset")))),
    ("protonPass.install", F(|_, _| text("Proton Pass"))),
    ("protonPass.disconnect", F(|_, _| text("Proton Pass"))),
    (
        "providers.disconnectService",
        F(|a, v| {
            let value = answer(v);
            let (provider, service) = (dig(value, &["provider"]), dig(value, &["service"]));
            if truthy(provider) && truthy(service) {
                return Some(json!(format!("{}/{}", written(provider), written(service))));
            }
            match (arg(a, 0).as_str(), arg(a, 1).as_str()) {
                (Some(first), Some(second)) => Some(json!(format!("{first}/{second}"))),
                _ => None,
            }
        }),
    ),
    (
        "voice.set",
        F(|a, v| {
            let given = arg(a, 0);
            let patch = if truthy(given) && (given.is_object() || given.is_array()) { given } else { &json!({}) };
            let mut names = Vec::new();
            match v {
                Some(value) if truthy(value) => {
                    names.extend(names_of(dig(value, &["changed"])));
                    names.extend(address_names(dig(value, &["addressChanged"])));
                }
                _ => {
                    names.extend(keys_of(patch).into_iter().filter(|name| ["stt", "tts", "live"].contains(&name.as_str())));
                    let providers = dig(patch, &["providers"]);
                    if truthy(providers) && providers.is_object() {
                        names.extend(
                            keys_of(providers)
                                .into_iter()
                                .filter(|name| ["openai", "azure", "custom"].contains(&name.as_str()))
                                .map(|name| format!("{name} address")),
                        );
                    }
                }
            }
            some_texts(names)
        }),
    ),
    (
        "voice.key",
        F(|a, v| {
            let provider = dig(answer(v), &["provider"]);
            if !provider.is_null() {
                return Some(provider.clone());
            }
            Some(if one_of(&["openai", "azure", "elevenlabs", "gemini", "custom"], arg(a, 0)) { arg(a, 0).clone() } else { Value::Null })
        }),
    ),
    (
        "images.set",
        F(|a, v| {
            let value = answer(v);
            let changed = dig(value, &["changed"]);
            let mut names: Vec<Value> =
                if changed.is_null() { keys_of(either(arg(a, 0), &json!({}))).into_iter().map(Value::String).collect() } else { spread(changed) };
            names.extend(address_names(dig(value, &["addressChanged"])).into_iter().map(Value::String));
            some(&Value::Array(names))
        }),
    ),
    (
        "images.key",
        F(|a, v| {
            let provider = dig(answer(v), &["provider"]);
            if !provider.is_null() {
                return Some(provider.clone());
            }
            Some(if one_of(&["openai", "gemini", "fal", "compatible"], arg(a, 0)) { arg(a, 0).clone() } else { Value::Null })
        }),
    ),
    (
        "panel.change",
        F(|_, v| {
            let value = answer(v);
            truthy(dig(value, &["id"])).then(|| json!(format!("{} ({})", written(dig(value, &["id"])), written(dig(value, &["action"])))))
        }),
    ),
    ("panel.routine.set", F(|_, v| panel_rate(answer(v)))),
    ("panel.routine.resume", F(|_, v| panel_rate(answer(v)))),
    (
        "panel.rollback",
        F(|_, v| {
            let value = answer(v);
            let id = dig(value, &["panel", "id"]);
            truthy(id).then(|| json!(format!("{} ({})", written(id), written(dig(value, &["versionId"])))))
        }),
    ),
    (
        "card.act",
        F(|_, v| {
            let value = answer(v);
            let id = dig(value, &["card", "id"]);
            truthy(id).then(|| json!(format!("{} ({})", written(id), written(dig(value, &["action"])))))
        }),
    ),
    (
        "card.setBrief",
        F(|_, v| {
            let value = answer(v);
            text(if truthy(dig(value, &["changed"])) {
                if truthy(dig(value, &["queued"])) { "updated (fresh post queued)" } else { "updated" }
            } else {
                "unchanged"
            })
        }),
    ),
    (
        "sharing.set",
        F(|a, v| {
            let value = answer(v);
            let access = either(dig(value, &["access"]), dig(arg(a, 1), &["access"]));
            let level = match access.as_str() {
                Some("private") => json!("private"),
                Some("members") => json!("picked people"),
                Some("team") => json!("all members"),
                _ => Value::Null,
            };
            level_of(either(dig(value, &["name"]), arg(a, 0)), &level)
        }),
    ),
    ("sharing.link", F(|a, v| level_of(either(dig(answer(v), &["name"]), arg(a, 0)), &json!("link")))),
    (
        "sharing.setLinks",
        F(|a, _| match arg(a, 0) {
            Value::Bool(true) => text("on"),
            Value::Bool(false) => text("off"),
            _ => None,
        }),
    ),
    ("team.approve", F(|_, v| Some(either(dig(answer(v), &["member", "id"]), dig(answer(v), &["id"])).clone()))),
    ("team.inviteToChat", F(|_, v| v.filter(|value| truthy(value)).map(chat_and_person))),
    ("team.removeFromChat", F(|_, v| v.filter(|value| truthy(value)).map(chat_and_person))),
    (
        "apps.connect",
        F(|a, v| {
            let value = answer(v);
            let chat = dig(value, &["chat"]);
            if truthy(chat) {
                return Some(json!(format!("{} (chat {})", written(dig(value, &["slug"])), written(chat))));
            }
            Some(either(dig(value, &["slug"]), arg(a, 0)).clone())
        }),
    ),
    (
        "apps.dismiss",
        F(|a, v| {
            let value = answer(v);
            // An argument sent as null reads "null", one that was not sent "undefined".
            let part = |name: &str, index: usize| match dig(value, &[name]) {
                Value::Null => a.get(index).map_or_else(|| "undefined".into(), js::string),
                said => js::string(said),
            };
            Some(json!(format!("{} (chat {})", part("slug", 0), part("chat", 1))))
        }),
    ),
    ("profile.picture", F(|a, _| text(if truthy(arg(a, 0)) { "set" } else { "cleared" }))),
    ("node.pause", F(|a, v| text(if dig(answer(v), &["paused"]) == &json!(true) || arg(a, 0) == &json!(true) { "paused" } else { "online" }))),
    ("node.wholeComputer", F(|a, v| text(if dig(answer(v), &["wholeComputer"]) == &json!(true) || arg(a, 0) == &json!(true) { "on" } else { "off" }))),
    (
        "node.execMode",
        F(|a, v| {
            let mode = dig(answer(v), &["execPolicy", "mode"]);
            if !mode.is_null() {
                return Some(mode.clone());
            }
            let wanted = if arg(a, 0).is_null() { String::new() } else { js::string(arg(a, 0)) }.to_lowercase();
            ["deny", "allowlist", "ask", "full"].contains(&wanted.as_str()).then(|| json!(wanted))
        }),
    ),
    (
        "node.allowlist.add",
        F(|a, _| match arg(a, 1).as_str().map(js::trim) {
            Some(pattern) if !pattern.is_empty() => text(pattern),
            _ => text("*"),
        }),
    ),
    ("node.allowlist.remove", F(|a, v| Some(either(dig(answer(v), &["removed"]), either(arg(a, 0), &json!("all"))).clone()))),
    ("node.revoke", F(|a, v| Some(either(dig(answer(v), &["revoked"]), either(arg(a, 0), &json!("all"))).clone()))),
    (
        "node.share",
        F(|a, v| {
            let value = answer(v);
            let shared = dig(value, &["project", "shared"]);
            let yes = if shared.is_null() { arg(a, 1) != &json!(false) } else { truthy(shared) };
            level_of(either(dig(value, &["project", "name"]), arg(a, 0)), &json!(if yes { "shared" } else { "unshared" }))
        }),
    ),
    (
        "node.convert.run",
        F(|a, v| {
            let value = answer(v);
            level_of(either(dig(value, &["job", "nodeName"]), dig(arg(a, 0), &["nodeName"])), either(dig(value, &["job", "status"]), &json!("run")))
        }),
    ),
    ("node.convert.undo", F(|a, v| Some(either(dig(answer(v), &["snapshotId"]), either(arg(a, 0), &json!("latest"))).clone()))),
    ("node.remote.control", F(|a, v| level_of(either(dig(answer(v), &["hostName"]), arg(a, 0)), arg(a, 1)))),
    ("hosts.unified", F(|a, _| text(if arg(a, 0) == &json!(true) { "on" } else { "off" }))),
    ("hosts.include", F(|a, _| level_of(arg(a, 0), &json!(if arg(a, 1) == &json!(true) { "included" } else { "excluded" })))),
    ("hosts.focus", F(|a, _| Some(if truthy(arg(a, 0)) { arg(a, 0).clone() } else { json!("local") }))),
    ("hosts.rename", F(|a, _| Some(if truthy(arg(a, 0)) { arg(a, 0).clone() } else { json!("local") }))),
    ("channels.add", F(|a, v| Some(either(dig(answer(v), &["label"]), either(dig(arg(a, 0), &["label"]), dig(arg(a, 0), &["kind"]))).clone()))),
    ("channels.pair.approve", F(|a, v| Some(either(dig(answer(v), &["connectionId"]), either(arg(a, 1), &json!("pair"))).clone()))),
    ("channels.pair.deny", F(|a, v| Some(either(dig(answer(v), &["connectionId"]), either(arg(a, 1), &json!("pair"))).clone()))),
    ("github.setRepo", F(|a, _| Some(either(arg(a, 0), &json!("repo")).clone()))),
    (
        "github.setSettings",
        F(|a, _| text(if truthy(dig(arg(a, 0), &["relayUserTokenFallback"])) { "relayUserTokenFallback:on" } else { "relayUserTokenFallback:off" })),
    ),
    ("github.unbind", F(|a, _| if truthy(arg(a, 0)) { Some(json!(js::string(arg(a, 0)))) } else { text("installation") })),
    ("goal.create", F(|a, v| Some(either(dig(answer(v), &["id"]), either(dig(arg(a, 0), &["parentGoalId"]), &json!("goal"))).clone()))),
    ("goal.progress", F(|a, _| Some(either(arg(a, 0), &json!("goal")).clone()))),
    ("goal.doc", F(|a, _| Some(either(arg(a, 0), &json!("goal")).clone()))),
    ("goal.note", F(|a, _| Some(either(arg(a, 0), &json!("goal")).clone()))),
    (
        "goal.letterRead",
        F(|a, _| {
            if truthy(arg(a, 0)) && truthy(arg(a, 1)) {
                Some(json!(format!("{}:{}", written(arg(a, 0)), written(arg(a, 1)))))
            } else {
                Some(either(arg(a, 0), &json!("goal")).clone())
            }
        }),
    ),
    (
        "goal.leadRespond",
        F(|a, _| {
            if truthy(arg(a, 1)) && truthy(arg(a, 2)) {
                Some(json!(format!("{} ({})", written(arg(a, 1)), written(arg(a, 2)))))
            } else {
                Some(either(arg(a, 1), &json!("lead")).clone())
            }
        }),
    ),
    ("simulators.install", F(|_, _| text("toolchain"))),
    ("simulators.boot", F(|a, v| Some(either(dig(answer(v), &["deviceId"]), dig(arg(a, 0), &["deviceId"])).clone()))),
    ("simulators.shutdown", F(|a, v| Some(either(dig(answer(v), &["deviceId"]), dig(arg(a, 0), &["deviceId"])).clone()))),
    (
        "simulators.input",
        F(|a, _| {
            let device = dig(arg(a, 0), &["deviceId"]);
            if !truthy(device) {
                return None;
            }
            let kind = dig(arg(a, 0), &["action", "kind"]);
            Some(json!(format!("{} ({})", written(device), if kind.is_null() { "input".to_owned() } else { written(kind) })))
        }),
    ),
    ("simulators.open", F(|a, _| Some(dig(arg(a, 0), &["chatId"]).clone()))),
    ("permissions.routine.set", F(permission_scope)),
    ("permissions.space.set", F(permission_scope)),
    ("permissions.recipients.revoke", Arg(0)),
    ("permissions.codes.revoke", Arg(0)),
];

fn permission_scope(args: &[Value], _: Option<&Value>) -> Option<Value> {
    if truthy(arg(args, 0)) && truthy(arg(args, 1)) {
        let inherit = json!("inherit");
        let level = either(arg(args, 2), &inherit);
        return Some(json!(format!("{} {} ({})", written(arg(args, 0)), written(arg(args, 1)), written(level))));
    }
    Some(arg(args, 0).clone())
}

fn chat_and_person(value: &Value) -> Value {
    json!(format!("{} ({})", written(dig(value, &["chat", "id"])), written(dig(value, &["person", "id"]))))
}

/// A preference's name as the log may write it: a letter, then up to 39 letters and dots.
fn is_preference_name(key: &str) -> bool {
    let mut chars = key.chars();
    chars.next().is_some_and(|first| first.is_ascii_alphabetic()) && key.len() <= 40 && chars.all(|c| c.is_ascii_alphabetic() || c == '.')
}

/// The calls of the host that only read, wait or talk in a chat: no line in the log. Every call is in this list, in [`CHANGES`] or in [`LOGS_ITSELF`].
pub const READS: &[&str] = &[
    "interactions.list",
    "skills.review",
    "chat.scriptCommand",
    "market.catalog",
    "market.skillImage",
    "market.skillPreview",
    "market.packPreview",
    "market.templatePreview",
    "market.recipeList",
    "market.recipePreview",
    "mcpCatalog.list",
    "piPackages.list",
    "status",
    "logs.read",
    "doctor",
    "events.wait",
    "pair.status",
    "devices.list",
    "bots.list",
    "bots.get",
    "providers.list",
    "providers.services",
    "providers.login.read",
    "providers.login.input",
    "providers.login.cancel",
    "models",
    "models.holds",
    "models.decisions",
    "orchestration.list",
    "orchestration.preview",
    "chat.open",
    "chat.list",
    "chat.send",
    "chat.read",
    "chat.stop",
    "runs.list",
    "routines.list",
    "plugins.list",
    "plugins.marketplaces",
    "plugins.refresh",
    "plugins.browse",
    "plugins.preview",
    "config.get",
    "config.describe",
    "relay.status",
    "update.status",
    "update.check",
    "methods",
    "resources",
    "telemetry.status",
    "learning.status",
    "identity.get",
    "plugins.get",
    "tools.list",
    "tools.get",
    "tools.import.preview",
    "tools.signIn.read",
    "tools.signIn.input",
    "tools.signIn.cancel",
    "skills.list",
    "skills.get",
    "bots.tools",
    "bots.toolPolicy.list",
    "bots.access",
    "bots.menu",
    "folders.list",
    "gadgets.get",
    "profile.status",
    "profile.home",
    "install.targets",
    "alarms.list",
    "people.list",
    "people.show",
    "people.search",
    "people.explain",
    "bots.flags",
    "bots.proactive",
    "bots.traces",
    "bots.trace",
    "bots.memory",
    "bots.memory.history",
    "bots.memory.search",
    "bots.memory.explain",
    "bots.memory.import.connectors",
    "bots.memory.import.parse",
    "bots.memory.import.status",
    "bots.profile",
    "bots.voiceContext",
    "bots.learning",
    "bots.upkeep",
    "bots.sections",
    "bots.sections.get",
    "bots.importable",
    "bots.import.preview",
    "bots.export",
    "bots.importFile.preview",
    "templates.list",
    "templates.get",
    "templates.import.preview",
    "templates.browse",
    "templates.market",
    "chats.list",
    "chats.get",
    "chats.goalLook",
    "chats.search",
    "chats.queue",
    "chats.helpers",
    "chats.mentions",
    "chats.aside",
    "chats.sections",
    "chats.projectLook",
    "chats.messages",
    "chats.export",
    "workers.list",
    "workers.show",
    "hooks.list",
    "hooks.get",
    "hooks.review",
    "hooks.runs",
    "market.hookPreview",
    "routines.get",
    "routines.runs",
    "routines.runDetail",
    "routines.review",
    "routines.when",
    "routines.schedules",
    "workflows.list",
    "workflows.export",
    "workflows.deliveries",
    "workflows.pipelines",
    "github.status",
    "github.installUrl",
    "projects.list",
    "projects.get",
    "projects.threadStatus",
    "projects.route",
    "projects.artifacts",
    "projects.changes",
    "projects.diff",
    "jobs.list",
    "jobs.setup",
    "jobs.status",
    "todos.list",
    "todos.get",
    "tasks.list",
    "tasks.inbox",
    "tasks.stats",
    "tasks.filters",
    "tasks.filterApply",
    "tasks.get",
    "tasks.notes",
    "notes.list",
    "notes.get",
    "notes.notebook",
    "artifacts.list",
    "artifacts.read",
    "artifacts.resolve",
    "wiki.tree",
    "wiki.find",
    "wiki.page",
    "wiki.search",
    "wiki.history",
    "wiki.version",
    "wiki.exportPlan",
    "preferences.get",
    "usage.report",
    "usage.export",
    "usage.turns",
    "usage.chat",
    "usage.cache",
    "usage.job",
    "usage.prices",
    "cache.info",
    "workspace.stats",
    "macTools.status",
    "credentials.list",
    "credentials.grants",
    "credentials.audit",
    "credentials.vault",
    "credentials.managers",
    "protonPass.installPlan",
    "protonPass.signInRead",
    "providers.usage",
    "providers.scan",
    "providers.installPlan",
    "providers.install.read",
    "providers.install.input",
    "providers.install.cancel",
    "providers.updatePlan",
    "permissions.overview",
    "permissions.routines",
    "permissions.spaces",
    "permissions.recipients.list",
    "permissions.recipients.audit",
    "permissions.codes.list",
    "voice.get",
    "voice.options",
    "voice.models.list",
    "images.get",
    "images.test",
    "space.list",
    "space.get",
    "panel.list",
    "panel.get",
    "panel.routine.review",
    "panel.dbQuery",
    "panel.versions",
    "panel.snapshot",
    "card.list",
    "card.get",
    "card.brief",
    "goal.read",
    "goal.leads",
    "sharing.list",
    "sharing.get",
    "sharing.preview",
    "sharing.getLinks",
    "team.get",
    "team.roles",
    "team.role",
    "team.groups",
    "team.invites",
    "team.requests",
    "team.members",
    "team.chatPeople",
    "team.look",
    "team.external.overview",
    "team.external.detail",
    "team.external.audit",
    "apps.list",
    "apps.connected",
    "apps.accounts",
    "apps.card",
    "node.status",
    "node.approvals",
    "node.audit",
    "node.convert.inspect",
    "node.convert.plan",
    "node.convert.status",
    "node.remote.status",
    "hosts.status",
    "channels.list",
    "channels.remoteBots",
    "channels.pair.list",
    "channels.test",
    "channels.logs",
    "channels.destinations",
    "payments.status",
    "payments.list",
    "payments.audit",
    "payments.policy",
    "files.places",
    "files.list",
    "files.find",
    "simulators.status",
    "simulators.hosts",
    "simulators.list",
    "simulators.frame",
];

/// The calls of a tool's sign-in. The dispatcher writes no line for them: the sign-in writes its own line once, when it is done.
pub const LOGS_ITSELF: &[&str] = &[
    "tools.signIn",
    "tools.signIn.answer",
    "tools.signIn.end",
    "plugins.signIn",
    "plugins.signIn.answer",
    "plugins.signIn.end",
    "protonPass.signInStart",
    "protonPass.signInInput",
    "protonPass.signInCancel",
];

/// Every call that changes something, by name, with how it names its thing.
pub static CHANGES: LazyLock<HashMap<&'static str, Spec>> = LazyLock::new(|| AUTO.iter().chain(RULES.iter()).copied().collect());

fn thing_of(spec: Spec, args: &[Value], value: Option<&Value>) -> Value {
    let value = answer(value);
    match spec {
        Null => Value::Null,
        Arg(index) => arg(args, index).clone(),
        ArgField(index, field) => dig(arg(args, index), &[field]).clone(),
        Val(path) => dig(value, path).clone(),
        ValOr(path, index) => either(dig(value, path), arg(args, index)).clone(),
        ValOrField(path, index, field) => either(dig(value, path), dig(arg(args, index), &[field])).clone(),
        F(rule) => rule(args, Some(value)).unwrap_or(Value::Null),
    }
}

/// The words a call that changes something leaves in the log: the call, then its thing when it has
/// a safe name for it. `None` for a call that is not a change. `value` is what it answered, or
/// nothing when it failed.
pub fn change_line(method: &str, args: &[Value], value: Option<&Value>) -> Option<String> {
    let spec = *CHANGES.get(method)?;
    let thing = thing_for_log(&thing_of(spec, args, value));
    let line = match thing {
        Some(thing) => format!("{method} {thing}"),
        None => method.to_owned(),
    };
    Some(js::trim(&line).to_owned())
}

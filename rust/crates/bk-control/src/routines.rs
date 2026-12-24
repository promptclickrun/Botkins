//! Routines, workflows and the GitHub agent (`control-routines.mjs`, and `routines.list`, `routines.run`,
//! `routines.pause` and `routines.resume` of `control.mjs`).
//!
//! A routine runs a bot on a schedule, with nobody watching. So `routines.review` says what a routine will be
//! before it is saved: the bot, the schedule in words, the next times and the prompt. The calls here check what
//! they are given with the app's own rules (the host's [`Schedules`]); this file only finds things by name and
//! shapes the answers.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js, json, time};
use bk_state::Doc;
use regex::Regex;

use crate::{
    api::{Api, Req, bad, coded, text, truth},
    lookup::{bot, selection},
    scripts::needs_script_yes,
    terminal::Schedules,
};

/// How often a repeating schedule has to run, at the most, before the person is asked: 15 minutes (`FAST_SCHEDULE_WARN_MS`).
const FAST_SCHEDULE_WARN_MS: i64 = 15 * 60_000;

/// What the routines feature gives, or the sentence for a host that has none.
fn rules(req: &Req) -> Result<Arc<dyn Schedules>> {
    req.terminal.schedules().ok_or_else(|| Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet."))
}

/// The app's own rules throw plain errors. A caller gets their sentence, as a refusal of what it gave.
fn checked<T>(done: Result<T>) -> Result<T> {
    done.map_err(|error| if error.code().is_some() { error } else { bad(error.message()) })
}

fn iso(ms: i64) -> String {
    time::iso(ms)
}

/// The time after `first`, one after the other: the next `count` times of a cron line, in a zone.
fn series(rules: &dyn Schedules, cron: &str, zone: &Value, first: i64, count: usize) -> Result<Vec<i64>> {
    let mut out = vec![first];
    while out.len() < count {
        let last = out[out.len() - 1];
        out.push(rules.next_time(cron, zone, last)?);
    }
    Ok(out)
}

/// How often a repeating schedule runs at its fastest, in whole minutes, when it runs more often than the fast-schedule
/// warning threshold; else none. Checked over the next 21 times from now.
fn fast_every(rules: &dyn Schedules, cron: &Value, zone: &Value, now: i64) -> Result<Option<i64>> {
    let Some(cron) = cron.as_str().filter(|cron| !cron.is_empty()) else { return Ok(None) };
    if rules.slow_enough(cron, FAST_SCHEDULE_WARN_MS, zone) {
        return Ok(None);
    }
    let times = series(rules, cron, zone, rules.next_time(cron, zone, now)?, 21)?;
    let least = times.windows(2).map(|pair| pair[1] - pair[0]).min().unwrap_or(0);
    Ok(Some(((least as f64 / 60_000.0).round() as i64).max(1)))
}

/// What the caller must say, as the last argument of a call that makes or keeps a fast schedule, after the person agreed.
fn agreed(mark: &Value) -> bool {
    mark.get("fastSchedule") == Some(&json!(true))
}

fn needs_agreement(minutes: i64) -> Error {
    let every = if minutes == 1 { "minute".to_owned() } else { format!("{minutes} minutes") };
    coded(
        "NEEDS_AGREEMENT",
        format!(
            "This schedule runs as often as every {every}. Each run uses one model turn, and a model turn can cost money. Show it to the person and ask first. `botkins routines` does that and needs --yes. A call to the socket carries {{ fastSchedule: true }} as its last argument once the person agreed."
        ),
    )
}

const FIELDS: [(&str, &[&str]); 5] =
    [("once", &["date", "time"]), ("daily", &["time"]), ("weekdays", &["time"]), ("weekly", &["time", "days"]), ("custom", &["cron"])];

fn field_name(key: &str) -> &'static str {
    match key {
        "date" => "date",
        "time" => "time of day",
        "days" => "days",
        _ => "cron line",
    }
}

/// A cadence in words. A cron line is said in words when it has a simple shape, else field by field (`meaning`).
pub fn meaning(describe: &dyn Fn(&Value) -> Result<String>, cadence: &Value) -> Result<String> {
    if cadence.at("kind") != &json!("custom") {
        return describe(cadence);
    }
    static SIMPLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]{1,2}) ([0-9]{1,2}) \* \* (\*|1-5|[0-6](?:,[0-6])*)$").expect("a fixed pattern"));
    let cron = js::one_line(&if cadence.at("cron").is_null() { String::new() } else { js::string(cadence.at("cron")) });
    if let Some(simple) = SIMPLE.captures(&cron) {
        let (minute, hour): (u32, u32) = (simple[1].parse().unwrap_or(99), simple[2].parse().unwrap_or(99));
        if minute <= 59 && hour <= 23 {
            let at = format!("{hour:02}:{minute:02}");
            return match &simple[3] {
                "*" => describe(&json!({"kind": "daily", "time": at})),
                "1-5" => describe(&json!({"kind": "weekdays", "time": at})),
                days => {
                    let mut set: Vec<u32> = days.split(',').filter_map(|day| day.parse().ok()).collect();
                    set.sort_unstable();
                    set.dedup();
                    describe(&json!({"kind": "weekly", "time": at, "days": set}))
                }
            };
        }
    }
    let part = |at: usize| cron.split(' ').nth(at).unwrap_or("undefined").to_owned();
    Ok(format!(
        "Cron fields: minute {}, hour {}, day of the month {}, month {}, day of the week {} (* is every one)",
        part(0),
        part(1),
        part(2),
        part(3),
        part(4)
    ))
}

/// A chat schedule (made in a chat with /every or /after) in words.
fn schedule_words(rules: &dyn Schedules, entry: &Value) -> Result<String> {
    if truth(entry.at("cadence")) {
        return rules.describe(entry.at("cadence"));
    }
    if truth(entry.at("cron")) {
        return Ok(format!("Cron · {}", js::string(entry.at("cron"))));
    }
    if truth(entry.at("recurring")) && truth(entry.at("intervalMs")) {
        let interval = js::to_number(entry.at("intervalMs"));
        let (size, name) = [(86_400_000.0, "day"), (3_600_000.0, "hour"), (60_000.0, "minute"), (1000.0, "second")]
            .into_iter()
            .find(|(unit, _)| interval % unit == 0.0 && interval >= *unit)
            .unwrap_or((1000.0, "second"));
        let count = (interval / size).round() as i64;
        return Ok(format!("Every {}", if count == 1 { name.to_owned() } else { format!("{count} {name}s") }));
    }
    Ok("Once".into())
}

/// A routine, or a schedule of a chat, with the chat it is in.
#[derive(Clone)]
struct Found {
    chat: Value,
    entry: Value,
}

impl Found {
    fn id(&self) -> &str {
        self.chat.text("id").unwrap_or("")
    }
}

/// A chat as JSON, without its messages.
fn chat_json(chat: &bk_state::Chat) -> Value {
    Value::Object(Doc::to_map(chat))
}

fn bot_name(req: &Req, id: &Value) -> Value {
    req.ws.read().bots().iter().find(|entry| Some(entry.id.as_str()) == id.as_str()).map_or(Value::Null, |entry| json!(entry.name))
}

/// Every routine, as `(chat, entry)`, of one bot when named.
fn routine_list(req: &Req, owner: Option<&str>) -> Vec<Found> {
    let state = req.ws.read();
    state
        .chats()
        .iter()
        .flat_map(|chat| {
            chat.schedules
                .iter()
                .flatten()
                .filter(|entry| truth(entry.at("routine")) && owner.is_none_or(|owner| owner.is_empty() || chat.bot_id == owner))
                .map(|entry| Found { chat: chat_json(chat), entry: entry.clone() })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// One of a list by its id, or by its name when exactly one has it. A name more than one has says which ones.
fn pick<T: Clone>(list: &[(String, Value, T)], reference: &Value, what: &str, see: &str, label: &dyn Fn(&T) -> String) -> Result<T> {
    let wanted = text(reference, 200, &format!("a {what}'s name or id"))?;
    if let Some((_, _, found)) = list.iter().find(|(id, ..)| *id == wanted) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&T> = list
        .iter()
        .filter(|(_, name, _)| if name.is_null() { String::new() } else { js::string(name) }.to_lowercase() == lower)
        .map(|(.., found)| found)
        .collect();
    if named.len() > 1 {
        let labels: Vec<String> = named.iter().map(|found| label(found)).collect();
        return Err(coded("AMBIGUOUS", format!("More than one {what} is called {wanted}: {}. Use its id.", labels.join("; "))));
    }
    named.first().map(|found| (*found).clone()).ok_or_else(|| coded("NOT_FOUND", format!("There is no {what} called {wanted}. See `{see}`.")))
}

fn found_label(req: &Req, found: &Found) -> String {
    format!("{} ({})", found.id(), bot_name(req, found.chat.at("botId")).as_str().unwrap_or("no bot"))
}

/// A routine by its id (its chat's id) or its name.
fn routine(req: &Req, reference: &Value) -> Result<Found> {
    let all: Vec<(String, Value, Found)> =
        routine_list(req, None).into_iter().map(|found| (found.id().to_owned(), found.entry.at("name").clone(), found)).collect();
    pick(&all, reference, "routine", "botkins routines list", &|found| found_label(req, found))
}

/// A chat by its id or its title, for the schedules and for a result's destination.
fn chat_named(req: &Req, chats: &[Value], reference: &Value, see: &str) -> Result<Value> {
    let all: Vec<(String, Value, Value)> = chats.iter().map(|chat| (js::string(chat.at("id")), chat.at("title").clone(), chat.clone())).collect();
    pick(&all, reference, "chat", see, &|chat| format!("{} ({})", js::string(chat.at("id")), bot_name(req, chat.at("botId")).as_str().unwrap_or("no bot")))
}

fn all_chats(req: &Req) -> Vec<Value> {
    req.ws.read().chats().iter().map(chat_json).collect()
}

/// `fastEvery` for a routine as it is kept.
fn fast_of(rules: &dyn Schedules, entry: &Value) -> Result<Option<i64>> {
    let cron = if truth(entry.at("recurring")) { entry.at("cron").clone() } else { Value::Null };
    fast_every(rules, &cron, entry.at("timezone"), bk_base::now_ms())
}

fn next_runs(rules: &dyn Schedules, entry: &Value, count: usize, now: i64) -> Result<Vec<i64>> {
    if truth(entry.at("recurring")) && truth(entry.at("cron")) {
        let cron = js::string(entry.at("cron"));
        let first = rules.next_time(&cron, entry.at("timezone"), now)?;
        return series(rules, &cron, entry.at("timezone"), first, count);
    }
    Ok(match entry.number("nextAt") {
        Some(at) if !truth(entry.at("recurring")) && at as i64 > now => vec![at as i64],
        _ => vec![],
    })
}

fn deliver_chat(req: &Req, deliver: &Value) -> Value {
    let Some(id) = deliver.text("chatId").filter(|id| !id.is_empty()) else { return Value::Null };
    req.ws.read().chats().iter().find(|chat| chat.id == id).and_then(|chat| chat.title.clone()).map_or(Value::Null, |title| json!(title))
}

fn invocation_of(req: &Req, text: &Value) -> Option<Value> {
    req.terminal.scripts().invocation(text.as_str().unwrap_or(""))
}

/// A routine whole, as `routines.get` shows it, with its schedule as data, its next times and its prompt (`instructions`).
fn routine_view(req: &Req, found: &Found) -> Result<Value> {
    let rules = rules(req)?;
    let mut out = list_view(req, found)?.as_object().cloned().unwrap_or_default();
    let entry = &found.entry;
    if let Some(cadence) = entry.get("cadence") {
        out.insert("schedule".into(), cadence.clone());
    }
    out.insert("meaning".into(), json!(meaning(&|cadence| rules.describe(cadence), entry.at("cadence"))?));
    out.insert("next".into(), json!(next_runs(&*rules, entry, 3, bk_base::now_ms())?.into_iter().map(iso).collect::<Vec<_>>()));
    if let Some(fast) = fast_of(&*rules, entry)? {
        out.insert("fastMinutes".into(), json!(fast));
    }
    let chat = deliver_chat(req, entry.at("deliver"));
    if truth(&chat) {
        out.insert("deliverChat".into(), chat);
    }
    // A routine whose prompt is a script command of Botkins' runs that script, with no model.
    if !truth(entry.at("script"))
        && let Some(command) = invocation_of(req, entry.at("prompt"))
    {
        out.insert("scriptCommand".into(), command);
    }
    Ok(Value::Object(out))
}

/// What `routines.list` shows of a routine: the app's own view, with its bot, whether it runs now and how its last run ended.
fn list_view(req: &Req, found: &Found) -> Result<Value> {
    let rules = rules(req)?;
    let mut out = rules.view(&req.ws, found.id(), &found.entry)?.as_object().cloned().unwrap_or_default();
    out.insert("bot".into(), bot_name(req, found.chat.at("botId")));
    out.insert("botId".into(), found.chat.at("botId").clone());
    out.insert("running".into(), json!(req.ws.active.has(found.id())));
    let last = req.ws.read().runs().iter().find(|run| run.chat_id == found.id()).map(|run| run.status.clone());
    out.insert("lastRun".into(), last.map_or(Value::Null, Value::from));
    Ok(Value::Object(out))
}

/// A schedule made in a chat.
fn schedule_view(req: &Req, rules: &dyn Schedules, chat: &Value, entry: &Value) -> Result<Value> {
    let enabled = entry.at("enabled") != &json!(false);
    Ok(json!({
        "chatId": chat.at("id"),
        "chat": chat.at("title"),
        "bot": bot_name(req, chat.at("botId")),
        "botId": chat.at("botId"),
        "id": entry.at("id"),
        "prompt": entry.at("prompt"),
        "when": schedule_words(rules, entry)?,
        "timezone": if entry.at("timezone").is_null() { Value::Null } else { entry.at("timezone").clone() },
        "enabled": enabled,
        "nextRun": match entry.number("nextAt") { Some(at) if enabled => json!(iso(at as i64)), _ => Value::Null },
    }))
}

fn chat_schedules(chat: &Value) -> Vec<Value> {
    chat.at("schedules").as_array().map(Vec::as_slice).unwrap_or_default().iter().filter(|entry| !truth(entry.at("routine"))).cloned().collect()
}

const CADENCE_KEYS: [&str; 5] = ["kind", "time", "days", "date", "cron"];

/// What a patch of a schedule gives: its own when it names another kind, else the old one with the patch laid over it.
fn merged_cadence(old: &Value, patch: &Value) -> Result<Value> {
    if !patch.is_object() {
        return Err(bad("Give the schedule as { kind, time?, days?, date?, cron? }."));
    }
    let kind = if patch.at("kind").is_null() { old.at("kind").clone() } else { patch.at("kind").clone() };
    let Some((_, allowed)) = FIELDS.iter().find(|(name, _)| Some(*name) == kind.as_str()) else {
        return Err(bad("A schedule is once, daily, weekdays, weekly or custom."));
    };
    for key in CADENCE_KEYS.iter().filter(|key| **key != "kind") {
        if patch.get(key).is_some() && !allowed.contains(key) {
            return Err(bad(format!("A {} schedule has no {}.", js::string(&kind), field_name(key))));
        }
    }
    let given: Map = CADENCE_KEYS.iter().filter_map(|key| patch.get(key).map(|value| (key.to_string(), value.clone()))).collect();
    let mut out = if kind == old.at("kind").clone() { old.as_object().cloned().unwrap_or_default() } else { Map::new() };
    out.extend(given);
    out.insert("kind".into(), kind);
    Ok(Value::Object(out))
}

/// A chat by its id or title for a result's destination: `{ to, chat?, chatId?, category? }` → the app's own form.
fn destination(req: &Req, deliver: Option<&Value>) -> Result<Option<Value>> {
    let Some(deliver) = deliver else { return Ok(None) };
    if deliver.is_null() {
        return Ok(Some(Value::Null));
    }
    let Some(given) = deliver.as_object() else { return Err(bad("Choose where the result goes.")) };
    let mut rest = given.clone();
    let Some(chat) = rest.shift_remove("chat") else { return Ok(Some(Value::Object(rest))) };
    if rest.contains_key("chatId") {
        return Err(bad("Name the chat once: `chat` or `chatId`."));
    }
    let chats: Vec<Value> = all_chats(req).into_iter().filter(|chat| !truth(chat.at("temporary"))).collect();
    rest.insert("chatId".into(), chat_named(req, &chats, &chat, "botkins chat list")?.at("id").clone());
    Ok(Some(Value::Object(rest)))
}

/// A routine's own model as words: "claude/claude-opus-5-5 · high".
fn model_words(model: &Value) -> String {
    let provider = if truth(model.at("provider")) { format!("{}/", js::string(model.at("provider"))) } else { String::new() };
    let effort = if truth(model.at("reasoningEffort")) { format!(" · {}", js::string(model.at("reasoningEffort"))) } else { String::new() };
    format!("{provider}{}{effort}", js::string(model.at("model")))
}

/// What a caller asked of a routine's model: left as it is, cleared, or this.
enum Model {
    Same,
    Clear,
    Set(Value),
}

/// `data.model` ("provider/model", or null for the routines default) with `data.effort`, as the app's choice.
async fn model_of(req: &Req, data: &Value) -> Result<Model> {
    let Some(model) = data.get("model") else {
        if data.get("effort").is_some() {
            return Err(bad("A thinking level goes with a model: --model <provider/model> --effort <level>."));
        }
        return Ok(Model::Same);
    };
    if model.is_null() || model == &json!("default") {
        return Ok(Model::Clear);
    }
    let mut chosen = selection(req, model, None).await?.as_object().cloned().unwrap_or_default();
    if let Some(effort) = data.get("effort") {
        chosen.insert("reasoningEffort".into(), json!(js::string(effort)));
    }
    Ok(Model::Set(Value::Object(chosen)))
}

/// What a routine will be, and what to give the app to make it so.
struct Plan {
    app: Map,
    review: Map,
}

/// `value ?? other`: the value unless it is null or absent.
fn or_else<'a>(first: Option<&'a Value>, second: &'a Value) -> &'a Value {
    first.filter(|value| !value.is_null()).unwrap_or(second)
}

fn put(map: &mut Map, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        map.insert(key.into(), value);
    }
}

/// What a routine will be, and what to give the app to make it so. `found` is none for a new one. For a change, `data` holds
/// only what changes. Nothing is saved here; a refusal is the app's own sentence.
async fn plan(req: &Req, found: Option<&Found>, data: &Value, now: i64) -> Result<Plan> {
    let rules = rules(req)?;
    if !data.is_object() {
        return Err(bad("Give the routine as an object."));
    }
    let entry = found.map_or(Value::Null, |found| found.entry.clone());
    if data.get("scriptInput").is_some() || (truth(entry.at("scriptInput")) && data.get("script") != Some(&Value::Null)) {
        return Err(bad("Ask the bot in a private chat to change a script with a saved API key. The owner reviews the whole script and endpoint there."));
    }
    let model = model_of(req, data).await?;
    let owner = match found {
        Some(found) => js::string(found.chat.at("botId")),
        None => js::string(bot(&req.ws, data.at("bot"))?.at("id")),
    };
    let cadence = match data.get("cadence") {
        Some(patch) => Some(merged_cadence(&if found.is_some() { entry.at("cadence").clone() } else { json!({}) }, patch)?),
        None => None,
    };
    let mut input = Map::new();
    put(&mut input, "name", (data.get("name").is_some() || entry.get("name").is_some()).then(|| or_else(data.get("name"), entry.at("name")).clone()));
    put(&mut input, "prompt", (data.get("prompt").is_some() || entry.get("prompt").is_some()).then(|| or_else(data.get("prompt"), entry.at("prompt")).clone()));
    put(&mut input, "cadence", cadence.clone().or_else(|| entry.get("cadence").cloned()));
    put(
        &mut input,
        "timezone",
        (data.get("timezone").is_some() || entry.get("timezone").is_some()).then(|| or_else(data.get("timezone"), entry.at("timezone")).clone()),
    );
    put(&mut input, "script", data.get("script").cloned().or_else(|| entry.get("script").cloned()));
    put(
        &mut input,
        "followUp",
        (data.get("followUp").is_some() || entry.get("followUp").is_some()).then(|| or_else(data.get("followUp"), entry.at("followUp")).clone()),
    );
    // A change of the result, of notifying or of the model alone leaves the schedule as it is, so a finished one-time routine can still take it (as the app does).
    let keeps_schedule = found.is_some() && ["name", "prompt", "cadence", "timezone", "script", "followUp"].iter().all(|key| data.get(key).is_none());
    let fields = if keeps_schedule {
        let mut kept = input.clone();
        for key in ["recurring", "cron", "nextAt"] {
            put(&mut kept, key, entry.get(key).cloned());
        }
        Value::Object(kept)
    } else {
        checked(rules.fields(&Value::Object(input), now))?
    };
    let final_model = match &model {
        Model::Same => found.and_then(|found| found.chat.get("model").cloned()).filter(truth),
        Model::Clear => None,
        Model::Set(model) => Some(model.clone()),
    };
    let wanted = destination(req, data.get("deliver"))?;
    // `routine`, which is the default, is never saved: the app answers undefined for it. A change to it then takes the old one away (null).
    let deliver: Option<Value> = match &wanted {
        None => None,
        Some(wanted) => {
            let by = if truth(entry.at("createdBy")) { js::string(entry.at("createdBy")) } else { "owner".into() };
            let checked_to = checked(rules.delivery(&req.ws, wanted, &owner, &by))?;
            Some(if checked_to.is_null() { Value::Null } else { checked_to })
        }
    };
    let notify = checked(rules.notify(data.at("notify")))?;
    let delete_after_run = checked(rules.delete_after_run(data.at("deleteAfterRun"), fields.at("cadence")))?;
    // Channel destinations ("channel-notify-v1"): a connection is named by id or label, as in `botkins channels`.
    let notify_channels: Option<Value> = match data.get("notifyChannels") {
        None => None,
        Some(given) if given.is_null() || given.as_array().is_some_and(Vec::is_empty) => Some(Value::Null),
        Some(given) => Some(checked(rules.notify_channels(&req.ws, given, entry.at("notifyChannels")))?),
    };
    let flag = |key: &str| truth(data.at(key));
    let mut app = Map::new();
    if found.is_some() {
        for key in ["name", "prompt"] {
            put(&mut app, key, data.get(key).cloned());
        }
        put(&mut app, "cadence", cadence.clone());
        put(&mut app, "timezone", data.get("timezone").cloned());
        put(&mut app, "deliver", deliver.clone());
        put(&mut app, "notify", notify.map(Value::from));
        put(&mut app, "notifyChannels", notify_channels.clone());
        put(&mut app, "script", data.get("script").cloned());
        put(&mut app, "followUp", data.get("followUp").cloned());
        put(&mut app, "allowReadyTasks", data.get("allowReadyTasks").map(|_| json!(flag("allowReadyTasks"))));
        put(&mut app, "deleteAfterRun", delete_after_run.map(Value::from));
        put(&mut app, "lightContext", data.get("lightContext").map(|_| json!(flag("lightContext"))));
        put(
            &mut app,
            "model",
            match &model {
                Model::Same => None,
                Model::Clear => Some(Value::Null),
                Model::Set(model) => Some(model.clone()),
            },
        );
    } else {
        app.insert("botId".into(), json!(owner));
        for key in ["name", "prompt", "cadence", "timezone"] {
            put(&mut app, key, data.get(key).cloned());
        }
        if let Some(deliver) = deliver.as_ref().filter(|deliver| truth(deliver)) {
            app.insert("deliver".into(), deliver.clone());
        }
        if notify == Some(false) {
            app.insert("notify".into(), json!(false));
        }
        if let Some(channels) = notify_channels.as_ref().filter(|channels| channels.as_array().is_some_and(|list| !list.is_empty())) {
            app.insert("notifyChannels".into(), channels.clone());
        }
        if !data.at("script").is_null() {
            app.insert("script".into(), data.at("script").clone());
            app.insert("followUp".into(), json!(data.at("followUp") == &json!(true)));
        }
        if data.at("allowReadyTasks") == &json!(true) {
            app.insert("allowReadyTasks".into(), json!(true));
        }
        if delete_after_run == Some(true) {
            app.insert("deleteAfterRun".into(), json!(true));
        }
        if data.at("lightContext") == &json!(true) {
            app.insert("lightContext".into(), json!(true));
        }
        if let Model::Set(model) = &model {
            app.insert("model".into(), model.clone());
        }
    }
    if found.is_some() && app.is_empty() {
        return Err(bad("Say what to change."));
    }
    let final_deliver: Option<Value> = match &deliver {
        None => entry.get("deliver").cloned(),
        Some(value) if value.is_null() => None,
        Some(value) => Some(value.clone()),
    };
    let was_notifying = entry.at("notify") != &json!(false);
    let final_notify = notify.unwrap_or(was_notifying);
    let final_delete =
        if fields.at("cadence").at("kind") != &json!("once") { false } else { delete_after_run.unwrap_or(entry.at("deleteAfterRun") == &json!(true)) };
    let final_light = if data.get("lightContext").is_some() { flag("lightContext") } else { entry.at("lightContext") == &json!(true) };
    let recurring_cron = if truth(fields.at("recurring")) { fields.at("cron").clone() } else { Value::Null };
    let fast = fast_every(&*rules, &recurring_cron, fields.at("timezone"), now)?;
    let times: Vec<i64> = if keeps_schedule {
        next_runs(&*rules, &entry, 2, now)?
    } else if truth(fields.at("recurring")) {
        series(&*rules, &js::string(fields.at("cron")), fields.at("timezone"), fields.number("nextAt").map_or(0, |at| at as i64), 2)?
    } else {
        vec![fields.number("nextAt").map_or(0, |at| at as i64)]
    };
    let mut review = Map::new();
    if let Some(found) = found {
        review.insert("id".into(), found.chat.at("id").clone());
    }
    put(&mut review, "name", fields.get("name").cloned());
    review.insert("bot".into(), bot_name(req, &json!(owner)));
    review.insert("botId".into(), json!(owner));
    put(&mut review, "instructions", fields.get("prompt").cloned());
    if truth(fields.at("script")) {
        review.insert("script".into(), fields.at("script").clone());
        review.insert("followUp".into(), json!(fields.at("followUp") == &json!(true)));
    } else if let Some(command) = invocation_of(req, fields.at("prompt")) {
        review.insert("scriptCommand".into(), command);
    }
    // Left out when the routine has no model of its own.
    if let Some(model) = final_model.as_ref().filter(|model| truth(model)) {
        review.insert("model".into(), json!(model_words(model)));
    }
    review.insert("cadence".into(), json!(rules.describe(fields.at("cadence"))?));
    review.insert("meaning".into(), json!(meaning(&|cadence| rules.describe(cadence), fields.at("cadence"))?));
    put(&mut review, "schedule", fields.get("cadence").cloned());
    put(&mut review, "timezone", fields.get("timezone").cloned());
    put(&mut review, "repeats", fields.get("recurring").cloned());
    let mut next = Vec::new();
    for time in &times {
        if *time == 0 {
            return Err(Error::new("Invalid time value"));
        }
        next.push(iso(*time));
    }
    review.insert("next".into(), json!(next));
    if let Some(minutes) = fast {
        review.insert("fastMinutes".into(), json!(minutes));
    }
    if let Some(deliver) = final_deliver.as_ref().filter(|deliver| truth(deliver)) {
        review.insert("deliver".into(), deliver.clone());
        let chat = deliver_chat(req, deliver);
        if truth(&chat) {
            review.insert("deliverChat".into(), chat);
        }
    }
    review.insert("notify".into(), json!(final_notify));
    let channels = match &notify_channels {
        None => entry.at("notifyChannels").clone(),
        Some(channels) => channels.clone(),
    };
    if channels.as_array().is_some_and(|list| !list.is_empty()) {
        review.insert("channels".into(), rules.describe_channels(&req.ws, &channels));
    }
    match data.get("allowReadyTasks") {
        Some(given) if truth(given) => drop(review.insert("allowReadyTasks".into(), json!(true))),
        Some(_) => {}
        None if entry.at("allowReadyTasks") == &json!(true) => drop(review.insert("allowReadyTasks".into(), json!(true))),
        None => {}
    }
    if final_delete {
        review.insert("deleteAfterRun".into(), json!(true));
    }
    if final_light {
        review.insert("lightContext".into(), json!(true));
    }
    if let Some(found) = found {
        review.insert("enabled".into(), json!(entry.at("enabled") != &json!(false)));
        let mut changes: Vec<&str> = Vec::new();
        let same = |a: &Value, b: &Value| a == b;
        if app.contains_key("name") && !same(fields.at("name"), entry.at("name")) {
            changes.push("name");
        }
        if app.contains_key("prompt") && !same(fields.at("prompt"), entry.at("prompt")) {
            changes.push("prompt");
        }
        if app.contains_key("cadence") && js::stringify(fields.at("cadence")) != js::stringify(entry.at("cadence")) {
            changes.push("schedule");
        }
        if app.contains_key("timezone") && !same(fields.at("timezone"), entry.at("timezone")) {
            changes.push("time zone");
        }
        let was_deliver = entry.get("deliver").cloned().unwrap_or(Value::Null);
        if deliver.is_some() && js::stringify(&final_deliver.clone().unwrap_or(Value::Null)) != js::stringify(&was_deliver) {
            changes.push("result");
        }
        if notify.is_some() && final_notify != was_notifying {
            changes.push("notifying");
        }
        if let Some(channels) = &notify_channels {
            let none = json!([]);
            let (now_list, was_list) =
                (if channels.is_null() { &none } else { channels }, if entry.at("notifyChannels").is_null() { &none } else { entry.at("notifyChannels") });
            if !rules.same_channels(now_list, was_list) {
                changes.push("channels");
            }
        }
        if data.get("script").is_some() && fields.at("script") != entry.at("script") {
            changes.push("script");
        }
        if data.get("followUp").is_some() && (fields.at("followUp") == &json!(true)) != (entry.at("followUp") == &json!(true)) {
            changes.push("follow-up action");
        }
        if !matches!(model, Model::Same) {
            let now_model = match &model {
                Model::Set(model) => model.clone(),
                _ => Value::Null,
            };
            if js::stringify(&now_model) != js::stringify(found.chat.at("model")) {
                changes.push("model");
            }
        }
        if data.get("allowReadyTasks").is_some() && flag("allowReadyTasks") != (entry.at("allowReadyTasks") == &json!(true)) {
            changes.push("ready tasks");
        }
        if final_delete != (entry.at("deleteAfterRun") == &json!(true)) {
            changes.push("delete after running");
        }
        if final_light != (entry.at("lightContext") == &json!(true)) {
            changes.push("light context");
        }
        review.insert("changes".into(), json!(changes));
    }
    Ok(Plan { app, review })
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    routines(api);
    workflows(api);
}

fn routines(api: &mut Api) {
    api.add("routines.list", |req| async move {
        let owner = if truth(req.arg(0)) { Some(js::string(bot(&req.ws, req.arg(0))?.at("id"))) } else { None };
        routine_list(&req, owner.as_deref()).iter().map(|found| list_view(&req, found)).collect::<Result<Vec<_>>>().map(Value::Array)
    });
    api.add("routines.run", |req| async move {
        let found = routine_found(&req, req.arg(0))?;
        let rules = rules(&req)?;
        let (ws, chat, log) = (req.ws.clone(), found.id().to_owned(), req.terminal.log());
        tokio::spawn(async move {
            if let Err(error) = rules.run(&ws, &chat).await {
                log.error(&format!("Routine run: {}", error.message()));
            }
        });
        list_view(&req, &routine_found(&req, &found.chat.at("id").clone())?)
    });
    for (name, enabled) in [("routines.pause", false), ("routines.resume", true)] {
        api.add(name, move |req| async move {
            let found = routine_found(&req, req.arg(0))?;
            rules(&req)?.set_enabled(&req.ws, found.id(), enabled)?;
            list_view(&req, &routine_found(&req, found.chat.at("id"))?)
        });
    }
    // One routine whole: its bot, its schedule in words and as data, its next times, its prompt (`instructions`), where its result goes.
    api.add("routines.get", |req| async move { routine_view(&req, &routine(&req, req.arg(0))?) });
    // A routine's latest runs, newest first: how each ended, and its reply (the first 2,000 characters). `limit` is 1 to 50.
    api.add("routines.runs", |req| async move {
        let found = routine(&req, req.arg(0))?;
        let limit = if req.has(1) { req.arg(1).clone() } else { json!(10) };
        let number = js::to_number(&limit).floor();
        let most = if number.is_finite() && number != 0.0 { number.clamp(1.0, 50.0) as usize } else { 10 };
        let state = req.ws.read();
        let chat = state.chat(found.id());
        let runs: Vec<Value> = state
            .runs()
            .iter()
            .filter(|run| run.chat_id == found.id())
            .take(most)
            .map(|run| {
                let reply = chat.and_then(|chat| {
                    // The last reply of the run, looked for from the end and not before the run began.
                    chat.messages
                        .since(bk_core::rules::place_since(chat, run.time))
                        .rev()
                        .find(|message| message.run_id.as_deref() == Some(run.id.as_str()) && message.role == "assistant" && message.interim != Some(true))
                        .and_then(|message| message.text.clone())
                });
                let mut out = Map::new();
                out.insert("id".into(), json!(run.id));
                out.insert("status".into(), json!(run.status));
                out.insert("trigger".into(), if run.field("trigger").is_null() { Value::Null } else { run.field("trigger") });
                out.insert("time".into(), if run.time != 0 { json!(iso(run.time)) } else { Value::Null });
                if let Some(finished) = run.finished.filter(|finished| *finished != 0) {
                    out.insert("finished".into(), json!(iso(finished)));
                }
                if let Some(detail) = run.detail.as_deref().filter(|detail| !detail.is_empty()) {
                    out.insert("detail".into(), json!(js::head(detail, 300)));
                }
                if truth(&run.field("silent")) {
                    out.insert("silent".into(), json!(true));
                }
                let script = run.field("script");
                if truth(&script) {
                    let mut ran = Map::new();
                    ran.insert("exitCode".into(), script.at("exitCode").clone());
                    if truth(script.at("timedOut")) {
                        ran.insert("timedOut".into(), json!(true));
                    }
                    out.insert("script".into(), Value::Object(ran));
                }
                let delivery = run.field("delivery");
                if truth(&delivery) {
                    out.insert("delivery".into(), json!({"to": delivery.at("to")}));
                }
                if let Some(reply) = reply.filter(|reply| !reply.is_empty()) {
                    out.insert("reply".into(), json!(js::head(&reply, 2000)));
                }
                Value::Object(out)
            })
            .collect();
        Ok(Value::Array(runs))
    });
    // One run of a routine in full, as its Runs tab opens it: how it ended, its length, model and tokens, the script's output and the reply.
    api.add("routines.runDetail", |req| async move {
        let found = routine(&req, req.arg(0))?;
        let run = text(req.arg(1), 200, "a run's id")?;
        let Some(detail) = rules(&req)?.run_detail(&req.ws, found.id(), &run) else {
            return Err(coded("NOT_FOUND", format!("This routine has no run {}. See `botkins routines runs`.", js::string(req.arg(1)))));
        };
        let mut out = detail.as_object().cloned().unwrap_or_default();
        out.insert("started".into(), json!(iso(detail.number("started").unwrap_or(0.0) as i64)));
        if let Some(finished) = detail.number("finished").filter(|finished| *finished != 0.0) {
            out.insert("finished".into(), json!(iso(finished as i64)));
        }
        Ok(Value::Object(out))
    });
    // What a routine will be, before anything is saved. `ref` is null for a new routine, whose `data` is
    // { bot, name, prompt, cadence, timezone?, deliver?, notify? }. With a routine, `data` holds only what changes.
    api.add("routines.review", |req| async move {
        let found = if req.arg(0).is_null() { None } else { Some(routine(&req, req.arg(0))?) };
        let planned = plan(&req, found.as_ref(), req.arg(1), bk_base::now_ms()).await?;
        Ok(Value::Object(planned.review))
    });
    // What a cadence means, from the app's own preview: { summary, meaning, timezone, repeats, next }.
    api.add("routines.when", |req| async move {
        let cadence = req.arg(0);
        if !cadence.is_object() {
            return Err(bad("Give the schedule as { kind, time?, days?, date?, cron? }."));
        }
        let preview = checked(req.handler("previewCadence", vec![cadence.clone(), req.arg(1).clone()]).await)?;
        let rules = rules(&req)?;
        let compiled = checked(rules.compile(cadence, preview.at("timezone"), bk_base::now_ms()))?;
        let next = if truth(compiled.at("recurring")) {
            series(&*rules, &js::string(compiled.at("cron")), preview.at("timezone"), preview.number("nextAt").map_or(0, |at| at as i64), 5)?
        } else {
            vec![preview.number("nextAt").map_or(0, |at| at as i64)]
        };
        Ok(json!({
            "summary": preview.at("summary"),
            "meaning": meaning(&|cadence| rules.describe(cadence), compiled.at("cadence"))?,
            "timezone": preview.at("timezone"),
            "repeats": compiled.at("recurring"),
            "next": next.into_iter().map(iso).collect::<Vec<_>>(),
        }))
    });
    // A new routine: { bot, name, prompt, cadence, timezone?, deliver?, notify? }. The answer is the routine whole.
    api.add("routines.add", |req| async move {
        let planned = plan(&req, None, req.arg(0), bk_base::now_ms()).await?;
        guard(&req, &planned, req.arg(1))?;
        let id = req.handler("createRoutine", vec![Value::Object(planned.app)]).await?;
        routine_view(&req, &routine(&req, &id)?)
    });
    // Changes a routine. `patch` holds only what changes (see `routines.review`).
    api.add("routines.edit", |req| async move {
        let found = routine(&req, req.arg(0))?;
        let planned = plan(&req, Some(&found), req.arg(1), bk_base::now_ms()).await?;
        guard(&req, &planned, req.arg(2))?;
        req.handler("updateRoutine", vec![found.chat.at("id").clone(), Value::Object(planned.app)]).await?;
        routine_view(&req, &routine(&req, found.chat.at("id"))?)
    });
    // Deletes a routine with its own chat and every run it kept.
    api.add("routines.remove", |req| async move {
        let found = routine(&req, req.arg(0))?;
        req.handler("deleteRoutine", vec![found.chat.at("id").clone()]).await?;
        Ok(json!({"removed": found.chat.at("id"), "name": found.entry.at("name")}))
    });
    // A copy of a routine, for the same bot or for `bot`, under its own name or under `name`. The copy has its own id.
    api.add("routines.duplicate", |req| async move {
        let found = routine(&req, req.arg(0))?;
        let mark = req.arg(3);
        // The copy runs the schedule of the routine, so a fast one is a new fast routine.
        if let Some(fast) = fast_of(&*rules(&req)?, &found.entry)?.filter(|_| !agreed(mark)) {
            return Err(needs_agreement(fast));
        }
        if !truth(found.entry.at("script")) {
            needs_script_yes(&*req.terminal.scripts(), found.entry.at("prompt"), mark, "The copy of this routine")?;
        }
        let target = if req.arg(1).is_null() { found.chat.at("botId").clone() } else { bot(&req.ws, req.arg(1))?.at("id").clone() };
        let renamed = if req.arg(2).is_null() { None } else { Some(text(req.arg(2), 80, "a name of up to 80 characters")?) };
        let id = req.handler("duplicateRoutine", vec![found.chat.at("id").clone(), target]).await?;
        if let Some(name) = renamed {
            req.handler("updateRoutine", vec![id.clone(), json!({"name": name})]).await?;
        }
        routine_view(&req, &routine(&req, &id)?)
    });
    // The prompts that chats scheduled for themselves (with /every or /after), newest chats first, for one bot or all.
    api.add("routines.schedules", |req| async move {
        let owner = if req.arg(0).is_null() { None } else { Some(js::string(bot(&req.ws, req.arg(0))?.at("id"))) };
        let rules = rules(&req)?;
        let mut out = Vec::new();
        for chat in all_chats(&req) {
            if owner.as_ref().is_some_and(|owner| !owner.is_empty() && chat.at("botId") != &json!(owner)) {
                continue;
            }
            for entry in chat_schedules(&chat) {
                out.push(schedule_view(&req, &*rules, &chat, &entry)?);
            }
        }
        Ok(Value::Array(out))
    });
    // Pauses, resumes or deletes one schedule of a chat: `action` is "pause", "resume" or "delete". A routine's own schedule is not changed here.
    api.add("routines.schedule", |req| async move {
        let action = req.arg(2);
        if !["pause", "resume", "delete"].iter().any(|name| action == &json!(name)) {
            return Err(bad("Say pause, resume or delete."));
        }
        let chats: Vec<Value> = all_chats(&req).into_iter().filter(|chat| !chat_schedules(chat).is_empty()).collect();
        let chat = chat_named(&req, &chats, req.arg(0), "botkins routines schedules")?;
        let id = js::to_number(req.arg(1));
        let schedules = chat.at("schedules").as_array().cloned().unwrap_or_default();
        let entry = schedules.iter().find(|item| item.number("id") == Some(id));
        if !id.is_finite() || id.fract() != 0.0 || entry.is_none() {
            return Err(coded(
                "NOT_FOUND",
                format!(
                    "The chat {} has no schedule with the number {}. See `botkins routines schedules`.",
                    js::string(chat.at("title")),
                    js::string(req.arg(1))
                ),
            ));
        }
        if entry.is_some_and(|entry| truth(entry.at("routine"))) {
            return Err(bad("That is a routine's own schedule. Use `botkins routines pause`, `resume` or `remove`."));
        }
        req.handler("changeSchedule", vec![chat.at("id").clone(), json!(id as i64), action.clone()]).await?;
        let mut out = json!({"chatId": chat.at("id"), "chat": chat.at("title"), "id": id as i64, "action": action});
        if action == &json!("delete") {
            out["removed"] = json!(true);
        } else {
            out["enabled"] = json!(action == &json!("resume"));
        }
        Ok(out)
    });
}

/// A routine by its id or its name, as `control.mjs` finds one for `routines.list`, `run`, `pause` and `resume`.
fn routine_found(req: &Req, reference: &Value) -> Result<Found> {
    let wanted = text(reference, 200, "a routine's name or id")?;
    let all = routine_list(req, None);
    if let Some(found) = all.iter().find(|found| found.id() == wanted) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Found> = all
        .iter()
        .filter(|found| if found.entry.at("name").is_null() { String::new() } else { js::string(found.entry.at("name")) }.to_lowercase() == lower)
        .collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one routine is called {wanted}. Use its id (see `botkins routines list`).")));
    }
    named.first().map(|found| (*found).clone()).ok_or_else(|| coded("NOT_FOUND", format!("There is no routine called {wanted}. See `botkins routines list`.")))
}

/// The two yeses a routine may need before it is saved: one for a fast schedule, one for a script command.
fn guard(req: &Req, planned: &Plan, mark: &Value) -> Result<()> {
    if let Some(minutes) = planned.review.get("fastMinutes").and_then(Value::as_i64).filter(|_| !agreed(mark)) {
        return Err(needs_agreement(minutes));
    }
    if planned.review.contains_key("scriptCommand") {
        needs_script_yes(&*req.terminal.scripts(), planned.review.at("instructions"), mark, "This routine")?;
    }
    Ok(())
}

// ── workflows and the GitHub agent ───────────────────────────────────────────────────────────────

fn workflows(api: &mut Api) {
    api.thin("workflows.list", "workflowsList", |_| Ok(vec![]));
    api.thin("workflows.add", "workflowCreate", |req| Ok(vec![req.arg(0).clone()]));
    api.thin("workflows.edit", "workflowUpdate", |req| Ok(vec![req.arg(0).clone(), req.arg(1).clone()]));
    api.add("workflows.remove", |req| async move {
        let name = req
            .ws
            .read()
            .key("workflows")
            .as_array()
            .and_then(|list| list.iter().find(|wf| wf.at("id") == req.arg(0)).map(|wf| wf.at("name").clone()))
            .filter(|name| !name.is_null());
        req.handler("workflowDelete", vec![req.arg(0).clone()]).await?;
        Ok(json!({"id": req.arg(0), "name": name.unwrap_or_else(|| req.arg(0).clone()), "removed": true}))
    });
    api.thin("workflows.pause", "workflowPause", |req| Ok(vec![req.arg(0).clone()]));
    api.thin("workflows.resume", "workflowResume", |req| Ok(vec![req.arg(0).clone()]));
    api.thin("workflows.run", "workflowRun", |req| Ok(vec![req.arg(0).clone(), req.arg(1).clone()]));
    api.thin("workflows.retry", "workflowRetryRun", |req| {
        let options = if req.arg(2).is_object() { json!({"allowUncertainRetry": req.arg(2).at("allowUncertainRetry") == &json!(true)}) } else { json!({}) };
        Ok(vec![req.arg(0).clone(), req.arg(1).clone(), options])
    });
    api.thin("workflows.approve", "workflowRespondApproval", |req| Ok(vec![req.arg(0).clone(), req.arg(1).clone(), req.arg(2).clone(), req.arg(3).clone()]));
    api.thin("workflows.cancel", "workflowCancelRun", |req| Ok(vec![req.arg(0).clone()]));
    api.thin("workflows.export", "workflowExportText", |req| Ok(vec![req.arg(0).clone()]));
    // ── Task pipelines ("task-pipelines-v1"): workflows in pipeline mode, and the built-in ones ──
    api.thin("workflows.pipelines", "taskPipelines", |req| Ok(vec![req.arg(0).clone()]));
    api.add("workflows.pipelineSave", |req| async move {
        if !req.arg(0).is_object() {
            return Err(bad("Give the pipeline as { name, stages }."));
        }
        req.handler("saveTaskPipeline", vec![req.arg(0).clone()]).await
    });
    api.add("workflows.pipelineDelete", |req| async move {
        req.handler("deleteTaskPipeline", vec![req.arg(0).clone()]).await?;
        Ok(json!({"id": req.arg(0), "removed": true}))
    });
    api.thin("workflows.import", "workflowImportText", |req| Ok(vec![req.arg(0).clone(), req.arg(1).clone()]));
    api.thin("workflows.deliveries", "workflowGithubDeliveries", |req| Ok(vec![req.arg(0).clone(), req.arg(1).clone(), req.arg(2).clone()]));
    api.thin("workflows.replay", "workflowGithubReplayLast", |req| Ok(vec![req.arg(0).clone(), req.arg(1).clone()]));
    api.add("workflows.webhook", webhook);
    api.thin("github.status", "githubAgentStatus", |_| Ok(vec![]));
    api.thin("github.installUrl", "githubAgentInstallUrl", |_| Ok(vec![]));
    api.thin("github.refresh", "githubAgentRefresh", |_| Ok(vec![]));
    api.thin("github.setRepo", "githubAgentSetRepo", |req| Ok(vec![req.arg(0).clone(), req.object(1)]));
    api.thin("github.setSettings", "githubAgentSetSettings", |req| Ok(vec![req.object(0)]));
    api.thin("github.unbind", "githubAgentUnbind", |req| Ok(vec![req.arg(0).clone()]));
}

fn workflow_of(req: &Req, id: &Value) -> Option<Value> {
    req.ws.read().key("workflows").as_array().and_then(|list| list.iter().find(|wf| wf.at("id") == id).cloned())
}

/// Changes a workflow's webhook: its auth mode, and its secret.
async fn webhook(req: Req) -> Result<Value> {
    let options = if req.arg(1).is_object() { req.arg(1).clone() } else { json!({}) };
    let Some(wf) = workflow_of(&req, req.arg(0)) else { return Err(coded("NOT_FOUND", "Workflow not found.")) };
    let nodes = wf.at("nodes").as_array().cloned().unwrap_or_default();
    let triggers: Vec<&Value> = nodes.iter().filter(|node| node.at("kind") == &json!("trigger") && node.at("triggerKind") == &json!("webhook")).collect();
    if triggers.is_empty() {
        return Err(coded("NOT_FOUND", "This workflow has no webhook trigger."));
    }
    let wanted = options.at("nodeId");
    let node = if truth(wanted) {
        triggers.iter().find(|node| node.at("id") == wanted).copied()
    } else if triggers.len() == 1 {
        Some(triggers[0])
    } else {
        None
    };
    let Some(node) = node else {
        return Err(bad(if truth(wanted) {
            format!("Webhook trigger \"{}\" not found.", js::string(wanted))
        } else {
            "This workflow has more than one webhook trigger. Pass --node <nodeId>.".to_owned()
        }));
    };
    if options.get("authMode").is_none() && options.get("secret").is_none() {
        return Err(bad("Pass --auth <standard|none|legacy> or --set-secret."));
    }
    // A webhook's auth mode and secret decide who can start a workflow whose steps use saved credentials. Like attaching
    // credentials, changing them there is the owner's, in the app.
    let credentialed =
        nodes.iter().any(|node| node.at("kind") == &json!("agent") && node.at("config").at("credentials").as_array().is_some_and(|list| !list.is_empty()));
    if credentialed {
        return Err(coded("NOT_IN_THE_APP", "This workflow has steps with saved credentials. Change its webhook's auth or secret in the Botkins app."));
    }
    let node_id = node.at("id").clone();
    if let Some(mode) = options.get("authMode") {
        if !["standard", "none", "legacy"].iter().any(|name| mode == &json!(name)) {
            return Err(bad("authMode must be standard, none, or legacy."));
        }
        let next: Vec<Value> = nodes
            .iter()
            .map(|entry| {
                if entry.at("id") != &node_id {
                    return entry.clone();
                }
                let mut changed = entry.as_object().cloned().unwrap_or_default();
                let mut config = entry.at("config").as_object().cloned().unwrap_or_default();
                config.insert("authMode".into(), mode.clone());
                changed.insert("config".into(), Value::Object(config));
                Value::Object(changed)
            })
            .collect();
        req.handler("workflowUpdate", vec![wf.at("id").clone(), json!({"nodes": next})]).await?;
    }
    if let Some(secret) = options.get("secret") {
        req.handler("workflowSetWebhookSecret", vec![wf.at("id").clone(), node_id.clone(), secret.clone()]).await?;
    }
    let updated = workflow_of(&req, wf.at("id")).unwrap_or(wf);
    let shown_node = updated.at("nodes").as_array().and_then(|list| list.iter().find(|entry| entry.at("id") == &node_id)).unwrap_or(node);
    let config = shown_node.at("config");
    let route = config.at("routeId");
    Ok(json!({
        "workflowId": updated.at("id"),
        "name": updated.at("name"),
        "nodeId": shown_node.at("id"),
        "routeId": if route.is_null() { Value::Null } else { route.clone() },
        "path": if truth(route) { json!(format!("/botkins/v1/webhooks/{}", js::string(route))) } else { Value::Null },
        "authMode": if config.at("authMode").is_null() { json!("legacy") } else { config.at("authMode").clone() },
        "hasSecret": truth(config.at("secretRef")) || truth(config.at("hasSecret")),
    }))
}

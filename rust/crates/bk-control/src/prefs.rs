//! Preferences, usage, the cache and the Mac tools (`control-prefs.mjs`).
//!
//! Each call wraps the app's own call, which checks what it is given. Two rules hold here:
//!  - A preference is one of a fixed list. A key that is not in it is refused.
//!  - A change that takes a question away or gives bots more room needs the mark `{ agreed: true }` from the caller: a looser
//!    approval level, `access.allBots`, `teamwork` and a few more switched on (`preferences.set`), and a Mac tool given more
//!    (`macTools.set`).
//!
//! The list of preferences and the words of their choices are in `data/preferences.json`, which `tests/preferences-table.mjs`
//! writes from the JavaScript host, less the choice of a harness: there is one here.

use std::sync::LazyLock;

use bk_base::{Json, Map, Result, Value, js, json};
use regex::Regex;

use crate::api::{Api, Req, bad, coded, truth};

static TABLE: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("../data/preferences.json")).unwrap_or(Value::Null));

fn table() -> &'static Value {
    &TABLE
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

const ON: [&str; 4] = ["on", "true", "yes", "1"];
const OFF: [&str; 4] = ["off", "false", "no", "0"];
const APPROVAL_ORDER: [&str; 4] = ["ask", "read", "assisted", "all"];

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|list| list.iter().map(js::string).collect()).unwrap_or_default()
}

/// The limit from the environment: 0 or "unlimited" for no limit, a whole number clamped to its range (`min` is 1 for tasks, 2 for replies), or nothing.
fn limit_from_env(name: &str, min: f64, max: f64) -> Option<f64> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^\s*(unlimited|none)\s*$"));
    static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*-?[0-9]{1,6}\s*$"));
    let raw = std::env::var(name).ok()?;
    if WORD.is_match(&raw) {
        return Some(0.0);
    }
    if !DIGITS.is_match(&raw) {
        return None;
    }
    let n: f64 = raw.trim().parse().ok()?;
    Some(if n <= 0.0 { 0.0 } else { n.max(if min > 1.0 { min } else { 0.0 }).min(max) })
}

/// A limit in force: the person's saved number (0 or a whole number in range), else the environment's, else none (0).
fn limit_in_force(saved: &Value, name: &str, min: f64, max: f64) -> Value {
    if let Some(n) = saved.as_f64().filter(|n| *n == 0.0 || (n.fract() == 0.0 && *n >= min && *n <= max)) {
        return json!(n as i64);
    }
    json!(limit_from_env(name, min, max).unwrap_or(0.0) as i64)
}

/// Puts in what the settings don't have, at every depth. What is there stays.
fn fill(settings: &mut Value, defaults: &Value) {
    let (Some(settings), Some(defaults)) = (settings.as_object_mut(), defaults.as_object()) else { return };
    for (key, usual) in defaults {
        match settings.get_mut(key) {
            Some(held) => fill(held, usual),
            None => {
                settings.insert(key.clone(), usual.clone());
            }
        }
    }
}

/// The settings as the app shows them, with the limits in force, the self-improvement number and where proactive alerts land.
fn settings(req: &Req) -> Value {
    let registry = req.ws.registry();
    let mut whole = match registry.shown().iter().find(|shown| shown.name == "settings") {
        Some(shown) => (shown.make)(&req.ws, &req.ws.read()),
        None => req.ws.read().key("settings").clone(),
    };
    fill(&mut whole, table().at("defaults"));
    let saved = req.ws.read().key("settings").clone();
    let chat_mode = if req.ws.read().key("proactive").list("newChatPeople").contains(&json!("owner")) { "new" } else { "main" };
    if let Some(map) = whole.as_object_mut() {
        map.insert("tasksMax".into(), limit_in_force(saved.at("tasksMax"), "BOTKINS_TASKS_MAX", 1.0, 9999.0));
        map.insert("tasksPerBot".into(), limit_in_force(saved.at("tasksPerBot"), "BOTKINS_TASKS_PER_BOT", 1.0, 9999.0));
        map.insert("repliesMax".into(), limit_in_force(saved.at("repliesMax"), "BOTKINS_REPLIES_MAX", 2.0, 9999.0));
        map.insert(
            "selfImprovementMaxChanges".into(),
            if saved.at("selfImprovementMaxChanges").is_null() { json!(3) } else { saved.at("selfImprovementMaxChanges").clone() },
        );
        // Never asked in this computer's window: listed, with no value.
        map.entry("aiSharing").or_insert(Value::Null);
        if let Some(proactive) = map.get_mut("proactive").and_then(Value::as_object_mut) {
            proactive.insert("chatMode".into(), json!(chat_mode));
        }
    }
    whole
}

/// A preference's value in the settings: the key's parts one level down each. Work in chat is saved only once someone picks it;
/// until then it is what the older pair says. Nothing for a value the settings do not have.
fn lookup(settings: &Value, key: &str) -> Option<Value> {
    let mut at = settings;
    let mut found = true;
    for part in key.split('.') {
        match at.get(part) {
            Some(next) => at = next,
            None => {
                found = false;
                break;
            }
        }
    }
    let value = found.then(|| at.clone());
    let display = settings.at("chatDisplay");
    match (key, &value) {
        ("chatDisplay.work", None) => {
            Some(json!(if display.at("steps") == &json!("open") || display.at("thinking") == &json!("open") { "full" } else { "lines" }))
        }
        ("chatDisplay.showThinking", None) => Some(json!(if display.get("work").is_some() {
            display.at("work") != &json!("off")
        } else {
            display.at("thinking") != &json!("hidden") && settings.at("showThinking") != &json!(false)
        })),
        ("chatDisplay.tools", None) => Some(json!(display.at("work") != &json!("off"))),
        _ => value,
    }
}

/// A preference's own key: exactly one of the list.
fn preference<'a>(key: &Value) -> Result<(&'a str, &'a Value)> {
    let specs = table().at("preferences");
    if let Some((name, spec)) = key.as_str().and_then(|key| specs.as_object().and_then(|map| map.get_key_value(key))) {
        return Ok((name.as_str(), spec));
    }
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.-]+$"));
    let shown = match key.as_str() {
        Some(text) if js::len(text) <= 60 && PLAIN.is_match(text) => text,
        _ => "that",
    };
    let keys: Vec<&str> = specs.as_object().map(|map| map.keys().map(String::as_str).collect()).unwrap_or_default();
    Err(coded("NOT_FOUND", format!("There is no preference called {shown}. The keys are: {}.", keys.join(", "))))
}

/// An integer typed as a number, or as digits.
fn number_of(value: &Value, digits: &Regex) -> f64 {
    match value {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) if digits.is_match(js::trim(text)) => js::trim(text).parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

fn whole(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0
}

fn word_of(value: &Value) -> Option<String> {
    value.as_str().map(|text| js::trim(text).to_lowercase())
}

/// A value as the app takes it, or a refusal that says what the key takes.
fn parse_preference(key: &str, spec: &Value, value: &Value) -> Result<Value> {
    let refuse = |what: &str| bad(format!("{key} takes {what}."));
    let values = strings(spec.at("values"));
    let (min, max) = (spec.number("min").unwrap_or(0.0), spec.number("max").unwrap_or(0.0));
    match spec.text("type").unwrap_or("") {
        "boolean" => {
            if value.is_boolean() {
                return Ok(value.clone());
            }
            let word = word_of(value).unwrap_or_default();
            if ON.contains(&word.as_str()) {
                return Ok(json!(true));
            }
            if OFF.contains(&word.as_str()) {
                return Ok(json!(false));
            }
            Err(refuse("on or off"))
        }
        "choice" => {
            let word = word_of(value).unwrap_or_default();
            values.iter().find(|item| item.to_lowercase() == word).map(|found| json!(found)).ok_or_else(|| refuse(&format!("one of {}", values.join(", "))))
        }
        "list" => {
            let words = words_of(value);
            let what = format!("some of {}, or none", values.join(", "));
            let Some(words) = words else { return Err(refuse(&what)) };
            let items: Vec<String> = words.iter().map(|item| js::trim(item).to_owned()).filter(|item| !item.is_empty()).collect();
            if items.len() == 1 && items[0].to_lowercase() == "none" {
                return Ok(json!([]));
            }
            let mut found: Vec<String> = Vec::new();
            for item in &items {
                let Some(entry) = values.iter().find(|entry| entry.to_lowercase() == item.to_lowercase()) else { return Err(refuse(&what)) };
                if !found.contains(entry) {
                    found.push(entry.clone());
                }
            }
            Ok(json!(found))
        }
        "ids" => {
            let Some(raw) = words_of(value) else { return Err(refuse("comma-separated IDs, or none")) };
            let items: Vec<String> = raw.iter().map(|item| js::trim(item).to_owned()).filter(|item| !item.is_empty()).collect();
            if items.len() == 1 && items[0].to_lowercase() == "none" {
                return Ok(json!([]));
            }
            if items.len() > 200 || items.iter().any(|id| js::len(id) > 128 || id.contains('\0')) {
                return Err(refuse("up to 200 IDs (max 128 characters each)"));
            }
            let mut out: Vec<String> = Vec::new();
            for item in items {
                if !out.contains(&item) {
                    out.push(item);
                }
            }
            Ok(json!(out))
        }
        "color" => {
            static COLOR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^#[0-9a-f]{6}$"));
            let word = value.as_str().map(js::trim).unwrap_or("");
            if word.to_lowercase() == "theme" {
                return Ok(json!("theme"));
            }
            if COLOR.is_match(word) { Ok(json!(word)) } else { Err(refuse("theme, or a color such as #3366cc")) }
        }
        "clock" => {
            static CLOCK: LazyLock<Regex> = LazyLock::new(|| re(r"^([01][0-9]|2[0-3]):[0-5][0-9]$"));
            let word = value.as_str().map(js::trim).unwrap_or("");
            if CLOCK.is_match(word) { Ok(json!(word)) } else { Err(refuse("a time of day as HH:MM, such as 22:30")) }
        }
        "turns" => {
            // A number, or its word: "off" (or 0) and 5 to 30. The app checks the range.
            static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]{1,2}$"));
            let (low, high) = (table().at("autoSummarize").number("min").unwrap_or(5.0), table().at("autoSummarize").number("max").unwrap_or(30.0));
            let word = word_of(value);
            let turns = if word.as_deref().is_some_and(|word| OFF.contains(&word)) { 0.0 } else { turns_of(value, word.as_deref(), &DIGITS) };
            if turns != 0.0 && !(whole(turns) && turns >= low && turns <= high) {
                return Err(refuse(&format!("off, or a number of turns from {low} to {high}")));
            }
            Ok(json!(turns as i64))
        }
        "minutes" => {
            static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]{1,4}$"));
            let word = word_of(value);
            let minutes = if word.as_deref().is_some_and(|word| OFF.contains(&word)) { 0.0 } else { turns_of(value, word.as_deref(), &DIGITS) };
            if minutes != 0.0 && !(whole(minutes) && minutes >= min && minutes <= max) {
                return Err(refuse(&format!("off, or {min} to {max} minutes")));
            }
            Ok(json!(minutes as i64))
        }
        "count" => {
            // "default" clears the person's setting: the limit is then the environment's, else the built-in one.
            static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]{1,3}$"));
            if value.is_null() || word_of(value).as_deref() == Some("default") {
                return Ok(Value::Null);
            }
            let n = number_of(value, &DIGITS);
            if !whole(n) || n < min || n > max {
                return Err(refuse(&format!("a number from {min} to {max}, or default")));
            }
            Ok(json!(n as i64))
        }
        "limit" => {
            // "default" clears the person's setting (the environment's limit, else none); "unlimited" (or 0) sets none.
            static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]{1,5}$"));
            static NONE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(unlimited|none|0)$"));
            if value.is_null() || word_of(value).as_deref() == Some("default") {
                return Ok(Value::Null);
            }
            if value.as_f64() == Some(0.0) || value.as_str().is_some_and(|text| NONE.is_match(js::trim(text))) {
                return Ok(json!(0));
            }
            let n = number_of(value, &DIGITS);
            if !whole(n) || n < min || n > max {
                return Err(refuse(&format!("a number from {min} to {max}, unlimited, or default")));
            }
            Ok(json!(n as i64))
        }
        "int" => {
            static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]{1,5}$"));
            let n = number_of(value, &DIGITS);
            if !whole(n) || n < min || n > max {
                return Err(refuse(&format!("a whole number from {min} to {max}")));
            }
            Ok(json!(n as i64))
        }
        "text" => match value.as_str() {
            Some(text) if (js::len(text) as f64) <= max => Ok(value.clone()),
            _ => Err(refuse(&format!("text of up to {max} characters"))),
        },
        "timezone" => {
            static CLEAR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(none|clear|null|unset|default)$"));
            if value.is_null() {
                return Ok(Value::Null);
            }
            let word = value.as_str().map(js::trim).unwrap_or("");
            if word.is_empty() || CLEAR.is_match(word) {
                return Ok(Value::Null);
            }
            match normalize_time_zone(word) {
                Some(zone) => Ok(json!(zone)),
                None => Err(refuse("an IANA time zone such as America/Chicago, or clear")),
            }
        }
        _ => Err(refuse("a different value")),
    }
}

/// Some words of a list, typed as one list or as comma-separated text; none when it is neither, or a part is not text.
fn words_of(value: &Value) -> Option<Vec<String>> {
    match value {
        Value::Array(list) => list.iter().map(|item| item.as_str().map(str::to_owned)).collect(),
        Value::String(text) => Some(text.split(',').map(str::to_owned).collect()),
        _ => None,
    }
}

/// What a number of turns or minutes is, as typed: a number, or digits.
fn turns_of(value: &Value, word: Option<&str>, digits: &Regex) -> f64 {
    match value {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(_) => word.filter(|word| digits.is_match(word)).and_then(|word| word.parse().ok()).unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// A time zone the app takes (`normalizeTimeZone`): the trimmed text, when a zone of that name is there.
fn normalize_time_zone(word: &str) -> Option<String> {
    let trimmed = js::trim(word);
    let plain = !trimmed.chars().any(
        |c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'),
    );
    (!trimmed.is_empty() && js::len(trimmed) <= 64 && plain && bk_base::time::zone(trimmed).is_some()).then(|| trimmed.to_owned())
}

/// The app's own patch for one key: "notifications.quietHours.from" is { notifications: { quietHours: { from } } }.
fn patch_of(key: &str, value: Value) -> Value {
    key.split('.').rev().fold(value, |inner, part| {
        let mut map = Map::new();
        map.insert(part.to_owned(), inner);
        Value::Object(map)
    })
}

/// What a switch gives bots, for each preference that gives them more room: a sentence, or nothing when the new value gives nothing
/// more (a tighter level, the same value, or a switch turned off).
fn widens(key: &str, now: &Value, next: &Value) -> Option<String> {
    let turned_on = next == &json!(true) && now != &json!(true);
    let on = |sentence: &str| turned_on.then(|| sentence.to_owned());
    match key {
        "approval" => {
            let at = |value: &Value| value.as_str().and_then(|word| APPROVAL_ORDER.iter().position(|level| *level == word)).map_or(-1, |at| at as i64);
            (at(next) > at(now)).then(|| {
                format!(
                    "The approval level {} is looser than {}: bots get more room, and some of their requests get a yes with no question to the person.",
                    js::string(next),
                    js::string(now)
                )
            })
        }
        "access.allBots" => {
            on("Turning on access for all bots lets every bot use every project: the grant that each bot has no longer limits it, so bots get more room.")
        }
        "teamwork" => on("Turning teamwork on lets a bot bring other bots into a chat to work for it: bots get more room."),
        "computerUse" => on("Turning on computer use lets bots in owner chats inspect and interact with native apps on this computer."),
        "realtimeComputerUse" => on("Turning on live computer use allows streaming computer use in owner chats on this computer."),
        "nativeBrowser" => on(
            "Turning on the built-in browser lets interactive owner-chat bots drive an isolated Chromium instance on this computer to browse public web pages.",
        ),
        "deviceSimulatorAgentControl" => on(
            "Turning on bot simulator control lets attended owner-chat bots list, open, screenshot, and send tap/swipe/text/key input to booted iOS Simulators and Android Emulators.",
        ),
        // An unattended bot that wakes on its own, reads the person's sources and spends their model.
        "proactive.enabled" => on(
            "Turning on the Proactive agent for this computer lets every bot that has its own Proactive agent switched on wake on its own, read what its tools reach (such as your inbox and calendar) and message you, with nobody watching. Each wake uses the model.",
        ),
        // It makes a login item on this computer: a program that starts at each login.
        "background.runAtStartup" => {
            on("Turning on run at startup makes Botkins start when the person logs in to this computer: it adds a login item to this computer.")
        }
        _ => None,
    }
}

/// The preferences by their keys: all of them, or the one named.
fn view(req: &Req, only: Option<&str>) -> Value {
    let shown = settings(req);
    let mut out = Map::new();
    for key in table().at("preferences").as_object().map(|map| map.keys()).into_iter().flatten() {
        if only.is_none_or(|only| only == key)
            && let Some(value) = lookup(&shown, key)
        {
            out.insert(key.clone(), value);
        }
    }
    Value::Object(out)
}

/// The days a usage report can cover.
fn days(value: &Value) -> Result<i64> {
    let allowed: Vec<i64> = table().at("usageDays").as_array().map(|list| list.iter().filter_map(Value::as_i64).collect()).unwrap_or_default();
    let count = if value.is_null() { 30.0 } else { js::to_number(value) };
    if allowed.iter().any(|day| *day as f64 == count) {
        return Ok(count as i64);
    }
    let (last, rest) = allowed.split_last().map_or((0, &[][..]), |(last, rest)| (*last, rest));
    Err(bad(format!("Choose {} or {last} days.", rest.iter().map(i64::to_string).collect::<Vec<_>>().join(", "))))
}

/// A report's other filters and its grouping, each checked by the report itself.
fn report_filters(value: &Value) -> Result<Map> {
    if value.is_null() {
        return Ok(Map::new());
    }
    if !value.is_object() {
        return Err(bad("Give the filters as { botId, chatId, billing, group }."));
    }
    let kinds = strings(table().at("billingKinds"));
    if value.get("billing").is_some_and(|billing| !kinds.contains(&js::string(billing)) || !billing.is_string()) {
        return Err(bad(format!("--billing is {}.", kinds.join(", "))));
    }
    let groups = strings(table().at("usageGroups"));
    if value.get("group").is_some_and(|group| !group.is_string() || !groups.contains(&js::string(group))) {
        return Err(bad("--group is day, week or month."));
    }
    Ok(["botId", "chatId", "billing", "group"]
        .iter()
        .filter_map(|key| value.get(key).filter(|given| given.as_str().is_some_and(|text| !text.is_empty())).map(|given| (key.to_string(), given.clone())))
        .collect())
}

/// A harness to narrow a usage report to: none, or its id.
fn harness_option(value: &Value) -> Result<Map> {
    static ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,63}$"));
    if value.is_null() {
        return Ok(Map::new());
    }
    match value.as_str() {
        Some(id) if ID.is_match(id) => Ok(Map::from_iter([("harness".to_owned(), json!(id))])),
        _ => Err(bad("Choose a harness by its id, such as botkins, copilot or claude.")),
    }
}

/// A report without the samples behind its medians.
fn without_samples(value: &Value) -> Value {
    match value {
        Value::Array(list) => Value::Array(list.iter().map(without_samples).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(key, inner)| !(key.as_str() == "samples" && inner.is_object() && inner.has("firstTokenMs")))
                .map(|(key, inner)| (key.clone(), without_samples(inner)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// A name from a short list: exact (any capitals), then the one that starts with it.
fn named(list: &[(String, String)], reference: &Value, what: &str, see: &str) -> Result<(String, String)> {
    let wanted = word_of(reference).unwrap_or_default();
    if wanted.is_empty() || js::len(&wanted) > 60 {
        return Err(bad(format!("Give {what}. {see}")));
    }
    let exact: Vec<&(String, String)> = list.iter().filter(|(id, name)| *id == wanted || name.to_lowercase() == wanted).collect();
    let found =
        if exact.is_empty() { list.iter().filter(|(id, name)| id.starts_with(&wanted) || name.to_lowercase().starts_with(&wanted)).collect() } else { exact };
    if found.len() > 1 {
        return Err(coded(
            "AMBIGUOUS",
            format!("More than one {what} starts with {wanted}: {}.", found.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(", ")),
        ));
    }
    found.first().map(|entry| (*entry).clone()).ok_or_else(|| coded("NOT_FOUND", format!("There is no {what} called {wanted}. {see}")))
}

fn pricing_overrides(req: &Req) -> Map {
    req.ws.read().key("settings").at("pricing").at("overrides").as_object().cloned().unwrap_or_default()
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    preferences(api);
    usage(api);
    storage(api);
    mac(api);
}

fn preferences(api: &mut Api) {
    // The socket cannot attest an owner gesture. Edits go through Settings or a reviewed proposal.
    api.now("orchestration.list", |req| {
        let rules = req.ws.read().key("settings").at("orchestrationRules").clone();
        Ok(if rules.is_null() { json!([]) } else { rules })
    });
    // What delegated work would run on: { botId?, role?, workType?, provider?, model?, effort? }.
    api.thin("orchestration.preview", "previewOrchestration", |req| Ok(vec![if req.arg(0).is_object() { req.arg(0).clone() } else { json!({}) }]));
    api.now("preferences.get", |req| {
        if !req.arg(0).is_null() {
            preference(req.arg(0))?;
        }
        Ok(view(req, req.arg(0).as_str()))
    });
    // Sets one preference. The answer is { key, value }, the value as it is now. A switch that gives bots more room needs `agreed: true`.
    api.add("preferences.set", |req| async move {
        let (key, spec) = preference(req.arg(0))?;
        let parsed = parse_preference(key, spec, req.arg(1))?;
        let now = lookup(&settings(&req), key).unwrap_or(Value::Null);
        if let Some(gives) = widens(key, &now, &parsed).filter(|_| req.arg(2).get("agreed") != Some(&json!(true))) {
            return Err(coded(
                "NEEDS_YES",
                format!("{gives} Show that to the person, and give `{{ \"agreed\": true }}` after the value (on the command line, `--yes`)."),
            ));
        }
        if key == "proactive.chatMode" {
            req.handler("setProactiveChatMode", vec![parsed]).await?;
        } else {
            req.handler("setPreferences", vec![patch_of(key, parsed)]).await?;
        }
        let mut out = Map::new();
        out.insert("key".into(), json!(key));
        if let Some(value) = lookup(&settings(&req), key) {
            out.insert("value".into(), value);
        }
        Ok(Value::Object(out))
    });
    // What runs a bot's turn, for a command line from before, which has a command to list the choices.
    api.now("preferences.harnesses", |_| {
        let one = table().at("harness");
        let (id, name, about) = (one.at("id"), one.at("name"), one.at("about"));
        Ok(json!({
            "chosen": id,
            "choices": [{"id": id, "about": about}],
            "engines": {"chosen": id, "choices": [{"id": id, "name": name, "about": about}]},
            "programs": [],
        }))
    });
}

fn usage(api: &mut Api) {
    // Turns, tokens and cost over 7, 30 or 90 days, by day, model, bot and harness; of one harness when it is named.
    api.add("usage.report", |req| async move {
        let range = days(req.arg(0))?;
        let mut options = harness_option(req.arg(1))?;
        options.extend(report_filters(req.arg(2))?);
        let report = req.handler("usage", vec![json!(range), Value::Object(options)]).await?;
        Ok(without_samples(&report))
    });
    // The per-turn ledger, newest first: [{ chatId?, botId?, limit? }].
    api.add("usage.turns", |req| async move {
        let given = if req.arg(0).is_object() || req.arg(0).is_array() { req.arg(0).clone() } else { json!({}) };
        let limit = given.get("limit");
        if limit.is_some_and(|limit| !limit.as_f64().is_some_and(|n| whole(n) && (1.0..=500.0).contains(&n))) {
            return Err(bad("--limit is a whole number from 1 to 500."));
        }
        let mut options = Map::new();
        for key in ["chatId", "botId"] {
            if let Some(text) = given.get(key).filter(|value| value.is_string()) {
                options.insert(key.into(), text.clone());
            }
        }
        if let Some(limit) = limit.filter(|limit| truth(limit)) {
            options.insert("limit".into(), limit.clone());
        }
        req.handler("usageTurns", vec![Value::Object(options)]).await
    });
    // A Botkins Router job's usage and trace: [jobId].
    api.add("usage.job", |req| async move {
        let id = req.arg(0).as_str().filter(|id| !id.is_empty() && js::len(id) <= 80);
        let Some(id) = id else { return Err(bad("Name the job by its id (the routed run that began it).")) };
        let report = req.handler("jobUsage", vec![json!(id)]).await?;
        if !truth(&report) {
            return Err(bad("There is no Botkins Router job with that id."));
        }
        Ok(report)
    });
    for (name, handler) in [("usage.chat", "chatUsage"), ("usage.cache", "chatCache")] {
        // One chat's breakdown (the /cost data), or its prompt cache window status and recent request rows: [chatId, { limit? }].
        api.add(name, move |req| async move {
            let Some(chat) = req.arg(0).as_str().filter(|chat| !chat.is_empty()) else {
                return Err(bad("Name the chat by its id (`botkins chats list` shows them)."));
            };
            let mut args = vec![json!(chat)];
            if truth(req.arg(1).at("limit")) {
                args.push(json!({"limit": req.arg(1).at("limit")}));
            }
            req.handler(handler, args).await
        });
    }
    // The Prices view: the source and its date, the overrides, and with a model its price.
    api.add("usage.prices", |req| async move {
        let model = req.arg(0).as_str().filter(|model| !model.is_empty());
        req.handler("usagePrices", model.into_iter().map(|model| json!(model)).collect()).await
    });
    // Sets a model's price override, USD per 1M tokens: [model, { input, output, cacheRead?, cacheWrite? }].
    api.add("usage.prices.set", |req| async move {
        let Some(model) = req.arg(0).as_str().map(js::trim).filter(|model| !model.is_empty()) else { return Err(bad("Name the model.")) };
        let lower = model.to_lowercase();
        let mut overrides: Map = pricing_overrides(&req).into_iter().filter(|(key, _)| key.to_lowercase() != lower).collect();
        overrides.insert(model.to_owned(), req.arg(1).clone());
        req.handler("setPreferences", vec![json!({"pricing": {"overrides": overrides}})]).await?;
        req.handler("usagePrices", vec![json!(model)]).await
    });
    // Takes a model's override away: [model].
    api.add("usage.prices.unset", |req| async move {
        let Some(model) = req.arg(0).as_str().map(js::trim).filter(|model| !model.is_empty()) else {
            return Err(coded("NOT_FOUND", "There is no price override for that model."));
        };
        let mut overrides = pricing_overrides(&req);
        let matching = if overrides.contains_key(model) {
            Some(model.to_owned())
        } else {
            overrides.keys().find(|key| key.to_lowercase() == model.to_lowercase()).cloned()
        };
        let Some(matching) = matching else { return Err(coded("NOT_FOUND", "There is no price override for that model.")) };
        overrides.shift_remove(&matching);
        req.handler("setPreferences", vec![json!({"pricing": {"overrides": overrides}})]).await?;
        req.handler("usagePrices", vec![]).await
    });
    // The same period as a CSV file: { name, days, text }. It is made from the recorded runs and kept nowhere.
    api.add("usage.export", |req| async move {
        let range = days(req.arg(0))?;
        let mut options = Map::new();
        options.insert("days".into(), json!(range));
        options.extend(harness_option(req.arg(1))?);
        options.insert("tab".into(), json!("overview"));
        options.insert("scope".into(), json!("view"));
        options.insert("format".into(), json!("csv"));
        if let Some(shape) = req.arg(2).as_object() {
            options.extend(shape.clone());
        }
        let file = req.handler("usageExportHere", vec![Value::Object(options)]).await?;
        if req.arg(2).is_null() {
            // Without a shape the file is the plain CSV of the period, named for its days.
            let mut out = Map::new();
            out.insert("name".into(), json!(format!("botkins-usage-{range}d.csv")));
            out.insert("days".into(), json!(range));
            out.insert("text".into(), file.at("text").clone());
            return Ok(Value::Object(out));
        }
        let mut out = file.as_object().cloned().unwrap_or_default();
        out.insert("days".into(), json!(range));
        Ok(Value::Object(out))
    });
}

fn storage(api: &mut Api) {
    // { bytes, catalogs }: the window's cache (none on this host), and the bot menus kept.
    api.thin("cache.info", "cacheInfo", |_| Ok(vec![]));
    // Forgets the bot menus (they are built again at their next use) and the window's cache.
    api.add("cache.clear", |req| async move {
        req.handler("clearCache", vec![]).await?;
        let mut out = Map::new();
        out.insert("cleared".into(), json!(true));
        out.extend(req.handler("cacheInfo", vec![]).await?.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(out))
    });
    // Stops the built-in Chromium browser if running and deletes its persistent profile data.
    api.thin("browser.clearProfile", "clearNativeBrowserProfile", |_| Ok(vec![]));
    api.thin("workspace.stats", "workspaceStats", |_| Ok(vec![]));
    api.thin("workspace.prune", "workspacePrune", |req| Ok(vec![req.object(0)]));
}

fn mac(api: &mut Api) {
    // The level of each tool, whether imsg is installed, and which permissions macOS has allowed.
    api.thin("macTools.status", "macToolsStatus", |_| Ok(vec![]));
    // Sets one tool to off, read or interact. A level that gives bots more than the one now needs `agreed: true`.
    api.add("macTools.set", |req| async move {
        let tools: Vec<(String, String)> = strings(table().at("macTools")).into_iter().map(|id| (id.clone(), table().at("macToolNames").text(&id).unwrap_or(&id).to_owned())).collect();
        let see = format!("They are: {}.", tools.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(", "));
        let (id, name) = named(&tools, req.arg(0), "Mac tool", &see)?;
        let levels = strings(table().at("macLevels"));
        let Some(wanted) = req.arg(1).as_str().and_then(|level| levels.iter().position(|known| known == level)) else {
            return Err(bad(format!("A level is one of {}.", levels.join(", "))));
        };
        // (A computer that is not a Mac gets no question: the app refuses any level above off, and that is the answer.)
        let now = req.ws.read().key("settings").at("macTools").text(&id).and_then(|level| levels.iter().position(|known| known == level)).unwrap_or(0);
        if bk_core::platform() == "darwin" && wanted > now && req.arg(2).get("agreed") != Some(&json!(true)) {
            return Err(coded(
                "NEEDS_YES",
                format!(
                    "The level {} gives bots more of {name} than {}: they read or send as the person on this Mac. Show that to the person, and give `{{ \"agreed\": true }}` after the level (on the command line, `--yes`).",
                    levels[wanted], levels[now]
                ),
            ));
        }
        let done = req.handler("setMacTool", vec![json!(id), json!(levels[wanted])]).await?;
        let mut out = Map::new();
        out.insert("tool".into(), json!(id));
        out.insert("name".into(), json!(name));
        out.extend(done.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(out))
    });
}

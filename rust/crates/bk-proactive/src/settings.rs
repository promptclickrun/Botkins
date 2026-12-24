//! The Proactive agent's settings, checked whole, and the migration of what an earlier shape saved.
//!
//! Follows `proactive-settings.mjs`. Two levels: `settings.proactive` is `{ enabled, bots }`, where `enabled` is the
//! computer's switch and `bots` holds each bot's own settings by bot id. A bot's entry is shared by everyone it
//! looks out for. `people` says who it looks out for: `{ [personId | "owner"]: { on, notify } }`.

use bk_base::{Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_team::proactive_rules::{active_hours_field, default_active_hours};

pub const WATCHES: [&str; 4] = ["runs", "tasks", "requests", "context"];
pub const EVERY: [i64; 4] = [15, 30, 60, 120];
pub const SWEEP_HOURS: [i64; 6] = [0, 1, 2, 3, 6, 12];
pub const MAX_PER_DAY: [i64; 4] = [3, 6, 10, 20];
pub const PROACTIVE_DELIVER: [&str; 2] = ["chat", "feed"];
pub const OWNER: &str = "owner";
/// The most people one bot looks out for: the owner and a whole team.
pub const MAX_PEOPLE: usize = 61;
/// The shape the state of the agent is written in. Shape 3 had several people but still kept each person's snoozes on each bot.
pub const PROACTIVE_SHAPE: i64 = 4;

/// One person's entry before anyone has changed it.
pub fn default_person() -> Value {
    json!({"on": true, "notify": true})
}

/// The computer's switch, and the bots that have settings. On from the start: a bot still does nothing until it is set up.
pub fn default_proactive() -> Value {
    json!({"enabled": true, "bots": {}})
}

/// A bot's own settings before anyone has changed them.
pub fn default_bot_proactive() -> Value {
    json!({
        "enabled": false,
        "setUp": false,
        "every": 30,
        "sweepHours": 3,
        "maxPerDay": 6,
        "activeHours": default_active_hours(),
        "deliver": "chat",
        "watch": WATCHES,
        "instructions": "",
        "people": {},
    })
}

fn plain(value: &Value) -> bool {
    value.is_object()
}

fn bot_field(key: &str) -> bool {
    key == "pausedBy" || default_bot_proactive().has(key)
}

fn pick(list: &[i64], value: &Value, what: &str) -> Result<i64> {
    // `includes` is strict: "30" is not 30.
    if let Some(found) = value.as_f64().and_then(|number| list.iter().copied().find(|item| *item as f64 == number)) {
        return Ok(found);
    }
    let listed: Vec<String> = list.iter().map(i64::to_string).collect();
    refuse!("Choose {what}: {}.", listed.join(", "))
}

fn pick_text<'a>(list: &[&'a str], value: &Value, what: &str) -> Result<&'a str> {
    if let Some(found) = value.as_str().and_then(|text| list.iter().copied().find(|item| *item == text)) {
        return Ok(found);
    }
    refuse!("Choose {what}: {}.", list.join(", "))
}

/// The computer's switch checked whole. `current` is what it was; the bots' own settings are not changed here.
pub fn proactive_field(value: &Value, current: &Value) -> Result<Value> {
    if !plain(value) {
        refuse!("Invalid Proactive agent setting");
    }
    if let Some(unknown) = value.as_object().into_iter().flat_map(|fields| fields.keys()).find(|key| *key != "enabled") {
        refuse!("Unknown Proactive agent setting: {unknown}. A bot's own settings are changed on its profile.");
    }
    let enabled = [value.at("enabled"), current.at("enabled")].into_iter().find(|item| !item.is_null()).cloned().unwrap_or(Value::Bool(true));
    let Value::Bool(enabled) = enabled else { refuse!("Choose on or off") };
    let bots = if plain(current.at("bots")) { current.at("bots").clone() } else { json!({}) };
    Ok(json!({"enabled": enabled, "bots": bots}))
}

/// The people a bot looks out for, checked whole. In a patch an entry changes only what it names, a new person
/// starts on and notified, and `null` takes a person out.
pub fn people_field(value: &Value, current: &Value) -> Result<Value> {
    if !plain(value) {
        refuse!("Choose who this bot looks out for.");
    }
    let mut next = Map::new();
    if let Some(held) = current.as_object() {
        for (id, entry) in held {
            if plain(entry) {
                next.insert(id.clone(), json!({"on": entry.yes("on"), "notify": !entry.no("notify")}));
            }
        }
    }
    for (id, entry) in value.as_object().into_iter().flatten() {
        if id.is_empty() || js::len(id) > 200 {
            refuse!("Unknown person");
        }
        if entry.is_null() {
            next.shift_remove(id);
            continue;
        }
        if !plain(entry) {
            refuse!("Choose on or off for each person.");
        }
        if let Some(unknown) = entry.as_object().into_iter().flatten().map(|(key, _)| key).find(|key| *key != "on" && *key != "notify") {
            refuse!("Unknown setting for a person: {unknown}");
        }
        let mut merged = default_person();
        for source in [next.get(id), Some(entry)].into_iter().flatten() {
            for (key, field) in source.as_object().into_iter().flatten() {
                merged.put(key, field.clone());
            }
        }
        let (Value::Bool(on), Value::Bool(notify)) = (merged.at("on").clone(), merged.at("notify").clone()) else {
            refuse!("Choose on or off for each person.")
        };
        next.insert(id.clone(), json!({"on": on, "notify": notify}));
    }
    if next.len() > MAX_PEOPLE {
        refuse!("A bot looks out for up to {MAX_PEOPLE} people.");
    }
    Ok(Value::Object(next))
}

/// One bot's settings checked whole. `current` is what they were; a patch changes only what it names.
pub fn bot_proactive_field(value: &Value, current: &Value) -> Result<Value> {
    if !plain(value) {
        refuse!("Invalid Proactive agent setting");
    }
    if let Some(unknown) = value.as_object().into_iter().flatten().map(|(key, _)| key).find(|key| !bot_field(key)) {
        refuse!("Unknown Proactive agent setting: {unknown}");
    }
    let mut next = default_bot_proactive();
    for source in [current, value] {
        for (key, field) in source.as_object().into_iter().flatten() {
            next.put(key, field.clone());
        }
    }
    let (Value::Bool(enabled), Value::Bool(set_up)) = (next.at("enabled").clone(), next.at("setUp").clone()) else { refuse!("Choose on or off") };
    if next.has("pausedBy") && next.at("pausedBy").as_str() != Some(OWNER) {
        refuse!("Only the owner can pause this bot's Proactive agent.");
    }
    let watch = next.at("watch");
    if !watch.as_array().is_some_and(|items| items.iter().all(|item| item.as_str().is_some_and(|text| WATCHES.contains(&text)))) {
        refuse!("Watch any of: {}.", WATCHES.join(", "));
    }
    let Some(instructions) = next.text("instructions").filter(|text| js::len(text) <= 2000) else {
        refuse!("Use up to 2,000 characters for the Proactive agent's instructions.")
    };
    let mut out = Map::new();
    out.insert("enabled".into(), enabled.into());
    if !enabled && next.text("pausedBy") == Some(OWNER) {
        out.insert("pausedBy".into(), OWNER.into());
    }
    out.insert("setUp".into(), set_up.into());
    out.insert("every".into(), pick(&EVERY, next.at("every"), "how often it checks, in minutes")?.into());
    out.insert("sweepHours".into(), pick(&SWEEP_HOURS, next.at("sweepHours"), "how often it looks around, in hours (0 for never)")?.into());
    out.insert("maxPerDay".into(), pick(&MAX_PER_DAY, next.at("maxPerDay"), "the preferred number of alerts per day")?.into());
    out.insert("activeHours".into(), active_hours_field(Some(next.at("activeHours")))?);
    out.insert("deliver".into(), pick_text(&PROACTIVE_DELIVER, next.at("deliver"), "where alerts go")?.into());
    let mut watched: Vec<Value> = Vec::new();
    for item in watch.as_array().into_iter().flatten() {
        if !watched.contains(item) {
            watched.push(item.clone());
        }
    }
    out.insert("watch".into(), Value::Array(watched));
    out.insert("instructions".into(), js::trim(instructions).into());
    let people = if value.has("people") { value.at("people").clone() } else { json!({}) };
    out.insert("people".into(), people_field(&people, current.at("people"))?);
    Ok(Value::Object(out))
}

/// A saved bot entry made whole, or nothing when it is not one. A value that is no longer valid keeps its usual value.
fn saved_bot(entry: &Value) -> Option<Value> {
    if !plain(entry) {
        return None;
    }
    let defaults = default_bot_proactive();
    let mut fields = Map::new();
    for (key, value) in entry.as_object().into_iter().flatten() {
        if !bot_field(key) {
            continue;
        }
        let mut one = Map::new();
        one.insert(key.clone(), value.clone());
        if let Ok(whole) = bot_proactive_field(&Value::Object(one), &defaults)
            && let Some(kept) = whole.get(key)
        {
            fields.insert(key.clone(), kept.clone());
        }
    }
    bot_proactive_field(&Value::Object(fields), &defaults).ok()
}

fn migrate_snoozes(gates: &mut Map, saved: &Value) -> Value {
    let mut snoozed = Map::new();
    for (person, keys) in saved.as_object().into_iter().flatten() {
        if plain(keys) {
            snoozed.insert(person.clone(), keys.clone());
        }
    }
    for bot in gates.values_mut() {
        let Some(people) = bot.get_mut("people").and_then(Value::as_object_mut) else { continue };
        for (person, held) in people.iter_mut() {
            if !plain(held.at("snoozed")) {
                continue;
            }
            let old = held.as_object_mut().and_then(|fields| fields.shift_remove("snoozed")).unwrap_or_default();
            for (key, until) in old.as_object().into_iter().flatten() {
                let Some(until) = until.as_f64().filter(|until| until.is_finite()) else { continue };
                let keys = snoozed.entry(person.clone()).or_insert_with(|| json!({}));
                if !plain(keys) {
                    *keys = json!({});
                }
                let held = keys.at(key).as_f64().unwrap_or(0.0);
                keys.put(key, bk_base::json::number(held.max(until)));
            }
        }
    }
    Value::Object(snoozed)
}

/// The settings and the state of the Proactive agent as saved, brought to the current shape: `{ settings, state }`.
/// Pure, and the current shape in gives the same shape out. A shape that can't be read gives the usual one.
///
/// - First, one bot was the agent: `settings.proactive` held `{ enabled, botId, every, … }` and the state
///   `{ chatId, seen, … }`. That bot became a proactive bot with the same settings, routine and gate state.
/// - Then each bot's agent worked for one `person`. Now it looks out for several: that person becomes
///   `people = { [person]: { on: <the bot's old switch>, notify: true } }`, and their gate state moves under
///   `people` too. Only a bot that was really running counts as set up.
///
/// The state carries `shape`, so this happens once: afterwards the owner's own Off is kept.
pub fn migrate_proactive(saved: &Value, state: &Value) -> (Value, Value) {
    let old = if plain(saved) { saved.clone() } else { json!({}) };
    let gate = if plain(state) { state.clone() } else { json!({}) };
    let shape = gate.whole("shape");
    if shape == Some(3) || shape == Some(PROACTIVE_SHAPE) {
        let mut bots = Map::new();
        for (id, entry) in old.object("bots").into_iter().flatten() {
            if let Some(mut kept) = saved_bot(entry) {
                if shape == Some(3) && entry.no("enabled") {
                    kept.put("pausedBy", OWNER);
                }
                bots.insert(id.clone(), kept);
            }
        }
        let mut gates = Map::new();
        for (id, held) in gate.object("bots").into_iter().flatten() {
            if !plain(held) {
                continue;
            }
            let people: Map =
                held.object("people").into_iter().flatten().filter(|(_, own)| plain(own)).map(|(person, own)| (person.clone(), own.clone())).collect();
            let mut kept = json!({"people": people});
            if plain(held.at("recommendations")) {
                kept.put("recommendations", held.at("recommendations").clone());
            }
            gates.insert(id.clone(), kept);
        }
        // Taking the snoozes out of the people comes first: `bots` below holds the people as they are left.
        let snoozed = migrate_snoozes(&mut gates, gate.at("snoozed"));
        let mut ordered = Map::new();
        ordered.insert("shape".into(), PROACTIVE_SHAPE.into());
        ordered.insert("bots".into(), Value::Object(gates));
        if let Some(people) = gate.at("newChatPeople").as_array() {
            let mut unique: Vec<Value> = Vec::new();
            for id in people.iter().filter(|id| id.is_string()) {
                if !unique.contains(id) {
                    unique.push(id.clone());
                }
            }
            ordered.insert("newChatPeople".into(), unique.into());
        }
        ordered.insert("reminders".into(), if plain(gate.at("reminders")) { gate.at("reminders").clone() } else { json!({}) });
        ordered.insert("snoozed".into(), snoozed);
        return (json!({"enabled": !old.no("enabled"), "bots": bots}), Value::Object(ordered));
    }
    // Before: one entry per bot, each with the one `person` it worked for.
    let mut before = Map::new();
    let mut gates_before = Map::new();
    if plain(old.at("bots")) {
        for (id, entry) in old.object("bots").into_iter().flatten() {
            if plain(entry) {
                before.insert(id.clone(), entry.clone());
            }
        }
        for (id, held) in gate.object("bots").into_iter().flatten() {
            if plain(held) {
                gates_before.insert(id.clone(), held.clone());
            }
        }
    } else if let Some(bot) = old.filled("botId") {
        // The bot that was the agent: its settings were the whole of `old`, and its state the whole of `gate`.
        let mut rest = old.as_object().cloned().unwrap_or_default();
        rest.shift_remove("enabled");
        rest.shift_remove("botId");
        rest.insert("enabled".into(), old.yes("enabled").into());
        before.insert(bot.to_owned(), Value::Object(rest));
        let mut held = gate.as_object().cloned().unwrap_or_default();
        held.shift_remove("botId");
        held.shift_remove("bots");
        if !held.is_empty() {
            gates_before.insert(bot.to_owned(), Value::Object(held));
        }
    }
    let was_on = old.yes("enabled");
    let mut bots = Map::new();
    let mut gates = Map::new();
    for (id, entry) in &before {
        let person = entry.filled("person").map_or_else(|| OWNER.to_owned(), |person| js::head(person, 200).to_owned());
        let mut own = entry.as_object().cloned().unwrap_or_default();
        for key in ["people", "setUp", "person"] {
            own.shift_remove(key);
        }
        let kept = saved_bot(&Value::Object(own)).unwrap_or_else(|| json!({}));
        let mut merged = kept.as_object().cloned().unwrap_or_default();
        if entry.no("enabled") {
            merged.insert("pausedBy".into(), OWNER.into());
        }
        merged.insert("setUp".into(), (was_on && kept.yes("enabled")).into());
        let mut people = Map::new();
        people.insert(person.clone(), json!({"on": kept.yes("enabled"), "notify": true}));
        merged.insert("people".into(), Value::Object(people));
        bots.insert(id.clone(), Value::Object(merged));
        if let Some(held) = gates_before.get(id) {
            let mut people = Map::new();
            people.insert(person, held.clone());
            gates.insert(id.clone(), json!({"people": people}));
        }
    }
    let snoozed = migrate_snoozes(&mut gates, &Value::Null);
    (json!({"enabled": true, "bots": bots}), json!({"shape": PROACTIVE_SHAPE, "bots": gates, "reminders": {}, "snoozed": snoozed}))
}

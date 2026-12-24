//! A working copy of what the skills' switches live in: the bots, the defaults for bots made later, and `state.skills`.
//!
//! The helpers of `bk-plugins` (`install_bots.rs`) change a JSON document with `bots`, `newBotOff` and `mcpServers` in it, as the JavaScript's
//! `state` is. A [`Sheet`] is such a document made from the held state; [`Sheet::commit`] writes back what was changed, and only that.

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_state::State;

use crate::disk::is_skill_name;

/// The fields of a bot that this crate changes.
const OWN: [&str; 4] = ["skillsOff", "mcpOff", "learnedSkills", "catalogSkills"];

/// The working copy.
pub struct Sheet {
    /// `{ bots, newBotOff, mcpServers, skills }`.
    pub doc: Value,
}

/// `state.skills` as the constructor of `Integrations` keeps it: only what is understood, in the order it is kept.
pub fn normalized(raw: &Value) -> Value {
    let mut kept = Map::new();
    let scripts: Vec<(String, &Value)> = match raw.at("scripts") {
        Value::Object(map) => bk_plugins::util::entries(map).into_iter().map(|(key, value)| (key.clone(), value)).collect(),
        Value::Array(list) => list.iter().enumerate().map(|(at, value)| (at.to_string(), value)).collect(),
        _ => Vec::new(),
    };
    for (name, hash) in scripts {
        if is_skill_name(&name) && hash.as_str().is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))) {
            kept.insert(name, hash.clone());
        }
    }
    let list = |key: &str| if raw.at(key).is_array() { raw.at(key).clone() } else { json!([]) };
    let mut skills = Map::new();
    if raw.at("standalone").is_array() {
        skills.insert("standalone".into(), raw.at("standalone").clone());
    }
    if bk_base::json::truthy(raw.at("catalog")) {
        skills.insert("catalog".into(), raw.at("catalog").clone());
    }
    if raw.at("listings").is_object() {
        skills.insert("listings".into(), raw.at("listings").clone());
    }
    skills.insert("folders".into(), list("folders"));
    skills.insert("plugins".into(), list("plugins"));
    skills.insert("disabled".into(), list("disabled"));
    if !kept.is_empty() {
        skills.insert("scripts".into(), Value::Object(kept));
    }
    Value::Object(skills)
}

/// `state.skills` as the state holds it: it was put in shape when the state was opened, and what is done to it since keeps the order that the
/// JavaScript gives it (a key that is dropped and put back comes last), so it is only put in shape again when it has gone out of it.
pub fn held(raw: &Value) -> Value {
    let kept = normalized(raw);
    if &kept == raw { raw.clone() } else { kept }
}

impl Sheet {
    /// The working copy of a state.
    pub fn of(state: &State) -> Self {
        let bots: Vec<Value> = state.bots().iter().filter_map(|bot| serde_json::to_value(bot).ok()).collect();
        let doc = json!({
            "bots": bots,
            "newBotOff": state.key("newBotOff").clone(),
            "mcpServers": state.key("mcpServers").clone(),
            "skills": held(state.key("skills")),
        });
        Self { doc }
    }

    /// `state.skills`.
    pub fn skills(&mut self) -> &mut Value {
        self.doc.fields().entry("skills").or_insert_with(|| json!({}))
    }

    /// A bot of the copy.
    pub fn bot(&self, id: &str) -> Option<&Value> {
        self.doc.list("bots").iter().find(|bot| bot.text("id") == Some(id))
    }

    /// A light copy for a turn: one bot, the defaults for bots made later and `state.skills`. It is made while the state is held and only reads it.
    pub fn light(state: &State, bot: Option<&Value>) -> Self {
        let doc = json!({
            "bots": bot.map(|bot| vec![bot.clone()]).unwrap_or_default(),
            "newBotOff": state.key("newBotOff").clone(),
            "mcpServers": [],
            "skills": held(state.key("skills")),
        });
        Self { doc }
    }

    /// A light copy of this one for one bot.
    pub fn single(&self, bot: &Value) -> Self {
        let doc = json!({
            "bots": [bot.clone()],
            "newBotOff": self.doc.at("newBotOff").clone(),
            "mcpServers": [],
            "skills": self.doc.at("skills").clone(),
        });
        Self { doc }
    }

    /// Writes what this copy changed, against `base` (what it was made from), back to the state. The state was free while the copy was changed,
    /// so a part that was changed there too is not written over: only what the copy changed is put in. What is the same is not touched, so
    /// nothing is saved for it. Says whether anything was written.
    pub fn commit(&self, base: &Value, state: &mut State) -> bool {
        let mut wrote = false;
        for key in ["skills", "newBotOff"] {
            let (ours, before) = (self.doc.at(key), base.at(key));
            if ours == before || (key == "newBotOff" && !ours.is_object()) {
                continue;
            }
            let live = state.key_mut(key);
            if live != ours {
                merge(live, before, ours);
                wrote = true;
            }
        }
        let before_of = |id: &str| base.list("bots").iter().find(|bot| bot.text("id") == Some(id));
        for row in self.doc.list("bots") {
            let Some(id) = row.text("id") else { continue };
            let Some(bot) = state.bot(id) else { continue };
            let was = before_of(id);
            let changed: Vec<&str> = OWN
                .iter()
                .copied()
                .filter(|key| was.map_or(bot.extra.get(*key), |was| was.get(*key)) != row.get(*key) && bot.extra.get(*key) != row.get(*key))
                .collect();
            if changed.is_empty() {
                continue;
            }
            if let Some(bot) = state.bot_mut(id) {
                wrote = true;
                for key in changed {
                    match row.get(key) {
                        Some(value) => {
                            bot.extra.insert(key.to_owned(), value.clone());
                        }
                        None => {
                            bot.extra.shift_remove(key);
                        }
                    }
                }
            }
        }
        wrote
    }
}

/// Puts what `ours` changed in `base` into `live`. When `live` is still `base` that is all of `ours`; when something else changed `live` meanwhile,
/// each key that `ours` changed is put in and the others stay as `live` has them.
fn merge(live: &mut Value, base: &Value, ours: &Value) {
    let (Some(held), Some(before), Some(wanted)) = (live.as_object_mut(), base.as_object(), ours.as_object()) else {
        *live = ours.clone();
        return;
    };
    if *held == *before {
        *live = ours.clone();
        return;
    }
    for key in before.keys().filter(|key| !wanted.contains_key(*key)) {
        held.shift_remove(key);
    }
    for (key, value) in wanted.iter().filter(|(key, value)| before.get(*key) != Some(*value)) {
        held.insert(key.clone(), value.clone());
    }
}

/// A value as a list to change; it is made one when it isn't.
pub fn list_of(value: &mut Value) -> &mut Vec<Value> {
    match value {
        Value::Array(list) => list,
        other => {
            *other = Value::Array(Vec::new());
            list_of(other)
        }
    }
}

/// The strings of a list; what is not a string is left out.
pub fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

/// Whether the list holds this text.
pub fn has(value: &Value, text: &str) -> bool {
    value.as_array().is_some_and(|list| list.iter().any(|item| item.as_str() == Some(text)))
}

/// `value.length > max` for a text, in UTF-16 units.
pub fn longer(text: &str, max: usize) -> bool {
    js::len(text) > max
}

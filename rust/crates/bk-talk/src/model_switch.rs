//! A chat's model switch as a divider in its history: "<previous model> → <selected model>".
//! Follows desktop/model-switch.mjs.
//!
//! The workspace pushes one when the person changes the chat's model (the picker, /model, a Router
//! level) and when Botkins Router moves a chat's sticky parent to another model. It is a saved
//! message (role "command" with `modelSwitch`), so it stays after a restart and reaches the phone and
//! the Link with the rest of the chat. The apps draw it as a divider, and it is never sent to a model
//! (the transcripts skip it).

use bk_base::{Json, Value, js, json::truthy};
use bk_state::Message;

use crate::util::{Fields, or};

const ROUTER_PROVIDER: &str = "botkins-router";

/// The picker's effort words.
pub fn effort_word(effort: &str) -> String {
    match effort {
        "xhigh" => "Extra high".into(),
        "max" => "Max".into(),
        "none" => "None".into(),
        "minimal" => "Minimal".into(),
        other => crate::util::capitalize(other),
    }
}

/// A choice's model name as the picker shows it: its catalog name, else its id made readable.
pub fn model_switch_name(choice: &Value, catalog: &[Value]) -> String {
    if choice.text("provider") == Some(ROUTER_PROVIDER) {
        return "Botkins Router".into();
    }
    let model = choice.at("model");
    let found = catalog.iter().find(|entry| entry.at("id") == model && (!choice.truthy("provider") || entry.at("provider") == choice.at("provider")));
    if let Some(name) = found.and_then(|found| found.filled("name")) {
        return name.to_owned();
    }
    let readable = bk_models::friendly_model(&js::string(or(model, &Value::from(""))));
    if readable.is_empty() { "Default model".into() } else { readable }
}

/// Whether two choices are the same model, provider and effort (a provider left out matches any).
pub fn same_choice(a: &Value, b: &Value) -> bool {
    if !a.truthy("model") || !b.truthy("model") {
        return a.truthy("model") == b.truthy("model");
    }
    if a.at("model") != b.at("model") {
        return false;
    }
    if a.truthy("provider") && b.truthy("provider") && a.at("provider") != b.at("provider") {
        return false;
    }
    or(a.at("reasoningEffort"), &Value::from("")) == or(b.at("reasoningEffort"), &Value::from(""))
}

/// The two labels of a switch. A Router choice always names its level ("Botkins Router · Lite").
/// Another model names its effort only when the effort changes, and then on both sides ("Default"
/// for one that has none), so neither side is ever blank.
pub fn model_switch_labels(from: &Value, to: &Value, catalog: &[Value]) -> (String, String) {
    let router = |choice: &Value| choice.text("provider") == Some(ROUTER_PROVIDER);
    let blank = Value::from("");
    // A Router side always names its level; an effort is compared only between two real models.
    let effort_changed = !router(from) && !router(to) && or(from.at("reasoningEffort"), &blank) != or(to.at("reasoningEffort"), &blank);
    let label = |choice: &Value| {
        let name = model_switch_name(choice, catalog);
        if router(choice) {
            let level = if choice.at("reasoningEffort").is_null() { "balanced".to_owned() } else { js::string(choice.at("reasoningEffort")) };
            return format!("{name} · {}", effort_word(&level));
        }
        if !effort_changed {
            return name;
        }
        let effort = if choice.truthy("reasoningEffort") { effort_word(&js::string(choice.at("reasoningEffort"))) } else { "Default".to_owned() };
        format!("{name} · {effort}")
    };
    (label(from), label(to))
}

fn brief(choice: &Value, label: &str) -> Value {
    let mut fields = Fields::new().put("model", choice.at("model").clone());
    for key in ["provider", "reasoningEffort"] {
        if choice.truthy(key) {
            fields = fields.put(key, choice.at(key).clone());
        }
    }
    fields.put("label", label).value()
}

/// How a switch is made.
#[derive(Clone, Copy)]
pub struct Switch<'a> {
    /// The models the host offers.
    pub catalog: &'a [Value],
    /// What made it: "picker", "command" (/model) or "router" (a sticky-parent switch).
    pub cause: &'a str,
    /// When, in milliseconds; now when it is not given.
    pub time: Option<i64>,
    /// The setting the new model comes from (`bk_core::chat_model::scope`).
    pub scope: Option<&'a str>,
    /// Made during a reply, which keeps its model: the new one starts with the next message.
    pub next: bool,
}

/// The divider message for a switch from `from` to `to`, or nothing when nothing changed.
pub fn model_switch_message(from: &Value, to: &Value, switch: Switch<'_>) -> Option<Message> {
    if !from.truthy("model") || !to.truthy("model") || same_choice(from, to) {
        return None;
    }
    let (from_label, to_label) = model_switch_labels(from, to, switch.catalog);
    let mut message = Message {
        role: "command".into(),
        text: Some(format!("{from_label} → {to_label}")),
        time: Some(switch.time.unwrap_or_else(bk_base::now_ms)),
        ..Message::default()
    };
    message.extra.insert("plain".into(), true.into());
    let mut detail = Fields::new().put("from", brief(from, &from_label)).put("to", brief(to, &to_label)).put("cause", switch.cause);
    if let Some(scope) = switch.scope.filter(|scope| !scope.is_empty()) {
        detail = detail.put("scope", scope);
    }
    if switch.next {
        detail = detail.put("next", true);
    }
    message.extra.insert("modelSwitch".into(), detail.value());
    Some(message)
}

/// True for a model-switch divider: a line in the chat, never part of what a model reads.
pub fn is_model_switch(message: &Message) -> bool {
    truthy(message.extra.at("modelSwitch"))
}

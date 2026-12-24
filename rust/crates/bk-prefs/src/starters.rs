//! Starter bots, offered on first run and first in "Start from template" (desktop/starters.mjs).
//!
//! The words are the JavaScript's own, written to `data/starters.json` by tests/generate.mjs and
//! checked against it by the golden test.

use std::sync::LazyLock;

use bk_base::{Json, Value};

/// Discretion for a bot that works on a person's own life: tell no more than the job needs, say
/// plainly what was done, and check work handed over by someone else before acting on it.
pub static DISCRETION: LazyLock<String> = LazyLock::new(|| file().text("discretion").unwrap_or_default().to_owned());

fn file() -> &'static Value {
    static FILE: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("data/starters.json")).unwrap_or_default());
    &FILE
}

/// The starter bots, in order. Each has `id`, `name`, `role`, `summary`, `instructions` and `look`;
/// `everyday` marks the six shown in the create flow, and `suggestProactive` a bot that should be
/// offered the Proactive agent once it is made.
pub fn starters() -> &'static [Value] {
    file().list("starters")
}

/// The six everyday starters shown in the create flow, in order.
pub fn everyday_starters() -> Vec<&'static Value> {
    starters().iter().filter(|starter| starter.truthy("everyday")).collect()
}

/// A starter by its id.
pub fn starter_by_id(id: Option<&Value>) -> Option<&'static Value> {
    let id = id?.as_str()?;
    starters().iter().find(|starter| starter.text("id") == Some(id))
}

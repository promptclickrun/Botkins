//! Botkins' own agent templates, bundled with the app and listed first in Marketplace › Agents
//! (desktop/agent-templates-first-party.mjs). The words are the JavaScript's own, written to
//! `data/first_party.json` by tests/generate.mjs and checked against it by the golden test.

use std::sync::LazyLock;

use bk_base::{Json, JsonMut, Value, json};

fn file() -> &'static Value {
    static FILE: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("data/first_party.json")).unwrap_or_default());
    &FILE
}

/// The marketplace the app's own templates come from.
pub fn marketplace() -> &'static Value {
    file().at("marketplace")
}

/// The characters a first-party template may wear.
pub fn newer_heads() -> &'static [Value] {
    file().list("newerHeads")
}

/// Kept for the Home starters; a template here doesn't use them.
pub fn starter_heads() -> &'static [Value] {
    file().list("starterHeads")
}

/// Botkins' own templates, after the Home starters.
pub fn first_party_templates() -> &'static [Value] {
    file().list("templates")
}

/// The Home starters as first-party templates, listed before every other one.
pub fn home_starters() -> &'static [Value] {
    file().list("homeStarters")
}

/// The listing fields a first-party template adds to a marketplace one.
pub fn contract_of(entry: &Value) -> Value {
    let mut out = json!({"deliverable": entry.at("deliverable"), "dayOne": entry.at("dayOne"), "approval": entry.at("approval"), "group": entry.at("group")});
    for key in ["pairing", "apps"] {
        if entry.truthy(key) {
            out.put(key, entry.at(key).clone());
        }
    }
    out
}

/// Every bundled template in the order shown: the starters, then Botkins' own.
pub fn bundled_templates() -> Vec<Value> {
    let starters = home_starters().iter().map(|entry| {
        let mut entry = entry.clone();
        entry.put("starter", true);
        entry
    });
    starters.chain(first_party_templates().iter().cloned()).collect()
}

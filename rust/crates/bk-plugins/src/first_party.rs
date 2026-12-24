//! Botkins' own agent templates, bundled with the app and listed first in Marketplace › Agents. It
//! follows `agent-templates-first-party.mjs`.
//!
//! The words are Botkins' own and are kept as the JavaScript builds them (`data/first-party-templates.json`,
//! written by `tests/generate.mjs data`): each template's instructions are made from the parts every
//! template has, and the Home starters come first.

use std::sync::LazyLock;

use bk_base::json::Json;
use bk_base::{Value, json};

static DATA: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../data/first-party-templates.json")).expect("the bundled templates are JSON"));

/// The marketplace the templates are listed under: `{ id, name, builtIn }`.
pub fn first_party_marketplace() -> Value {
    DATA.at("marketplace").clone()
}

/// The characters a first-party template may wear.
pub fn newer_heads() -> Vec<&'static str> {
    DATA.texts("newerHeads")
}

/// The characters kept for the Home starters.
pub fn starter_heads() -> Vec<&'static str> {
    DATA.texts("starterHeads")
}

/// Every bundled template in the order shown: the starters, then Botkins' own.
pub fn bundled_templates() -> Vec<Value> {
    DATA.list("templates").to_vec()
}

/// The listing fields a first-party template adds to a marketplace one.
pub fn contract_of(entry: &Value) -> Value {
    let mut out = json!({ "deliverable": entry.at("deliverable"), "dayOne": entry.at("dayOne"), "approval": entry.at("approval"), "group": entry.at("group") });
    if bk_base::json::truthy(entry.at("pairing")) {
        out["pairing"] = entry.at("pairing").clone();
    }
    if bk_base::json::truthy(entry.at("apps")) {
        out["apps"] = Value::Array(entry.list("apps").to_vec());
    }
    out
}

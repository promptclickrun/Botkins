//! Replays the golden vectors of what a provider says about a plan (`providerusage.mjs`).
mod common;

use bk_plans::usage::{claude_plan, claude_usage, codex_usage, copilot_plan, copilot_usage, instant, normalize_usage};
use common::{golden, recorded, same};
use serde_json::{Value, json};

const NOW: i64 = 1_800_000_000_000;

/// What a call that may refuse answered, in the generator's shape.
fn said(result: bk_base::Result<Value>) -> Value {
    match result {
        Ok(value) => json!({"ok": value}),
        Err(error) => json!({"error": error.message()}),
    }
}

/// What a call that may say nothing answered.
fn maybe(value: Option<Value>) -> Value {
    value.map_or_else(|| json!({}), |value| json!({"ok": value}))
}

#[test]
fn instants() {
    for case in golden("usage-instant") {
        let input = recorded(&case["i"]);
        let input = if input.get("number").is_some() { Value::Null } else { input };
        same(&case, &maybe(instant(&input).map(Value::from)), &case["o"]);
    }
}

#[test]
fn claude_plans() {
    for case in golden("usage-claude-plan") {
        let (s, t) = (recorded(&case["i"]["s"]), recorded(&case["i"]["t"]));
        same(&case, &json!({"ok": claude_plan(&s, &t)}), &case["o"]);
    }
}

#[test]
fn claude() {
    for case in golden("usage-claude") {
        same(&case, &said(claude_usage(&recorded(&case["i"]))), &case["o"]);
    }
}

#[test]
fn codex() {
    for case in golden("usage-codex") {
        same(&case, &said(codex_usage(&recorded(&case["i"]))), &case["o"]);
    }
}

#[test]
fn copilot_plans() {
    for case in golden("usage-copilot-plan") {
        same(&case, &maybe(copilot_plan(&recorded(&case["i"])).map(Value::from)), &case["o"]);
    }
}

#[test]
fn copilot() {
    for case in golden("usage-copilot") {
        let (quota, user) = (recorded(&case["i"]["quota"]), recorded(&case["i"]["user"]));
        same(&case, &said(copilot_usage(&quota, &user, NOW)), &case["o"]);
    }
}

#[test]
fn normalized() {
    for case in golden("usage-normalize") {
        same(&case, &json!({"ok": normalize_usage(&recorded(&case["i"]), NOW)}), &case["o"]);
    }
}

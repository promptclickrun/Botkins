//! Replays the golden vectors of how plans, models and sign-in answers are named (the provider modules `codex`, `claude` and `copilot`).
mod common;

use bk_plans::providers::{
    claude::claude_model_name,
    codex::{fast_modes, plan_name, sign_in_page},
    copilot::login_answer,
};
use common::{golden, recorded, same};
use serde_json::{Value, json};

#[test]
fn plans() {
    for case in golden("names-plan") {
        same(&case, &json!({"ok": plan_name(&recorded(&case["i"]))}), &case["o"]);
    }
}

#[test]
fn pages() {
    for case in golden("names-page") {
        same(&case, &json!({"ok": sign_in_page(case["i"].as_str().unwrap_or(""))}), &case["o"]);
    }
}

#[test]
fn speeds() {
    for case in golden("names-fast") {
        same(&case, &json!({"ok": Value::Object(fast_modes(&case["i"]))}), &case["o"]);
    }
}

#[test]
fn claude() {
    for case in golden("names-claude") {
        same(&case, &json!({"ok": claude_model_name(&case["i"])}), &case["o"]);
    }
}

#[test]
fn logins() {
    for case in golden("names-login") {
        let got = login_answer(&recorded(&case["i"])).map_or_else(|| json!({}), |answer| json!({"ok": answer}));
        same(&case, &got, &case["o"]);
    }
}

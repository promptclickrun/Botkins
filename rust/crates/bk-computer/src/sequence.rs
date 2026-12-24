//! A sequence is a client of single, independently authorized actions. Never send a batch to the driver or to another computer, even if
//! the first step is approved.
//!
//! Follows computer-sequence.mjs.

use std::future::Future;

use bk_base::{Error, Json, Map, Result, Value, js, json};

use crate::tree::Node;

/// The most steps one sequence has.
pub const MAX_STEPS: usize = 8;

const ACTIONS: [&str; 9] = ["click", "double_click", "right_click", "type_text", "set_value", "press_key", "hotkey", "scroll", "drag"];
const CHECKS: [&str; 8] = ["changed", "focused", "checked", "unchecked", "enabled", "disabled", "value_matches", "delivered"];
const STEP_FIELDS: [&str; 14] = ["action", "element_token", "role", "label", "text", "key", "keys", "delta_x", "delta_y", "x", "y", "to_x", "to_y", "expect"];
/// The version of `computer.step` that takes named controls, drags and the outcome "delivered".
pub const STEP_VERSION: i64 = 2;

/// Ends the refusal of a step that names its control or drags: nothing reached the app for it. Such a refusal is an outcome of the
/// sequence, which so says what ran; on a paired computer it comes back as words only.
pub const NOT_SENT: &str = " Nothing was sent for this step.";

/// What a sequence of this kind says to the person who asked.
pub const SEQUENCE_DESCRIPTION: &str = "Run 1 to 8 background accessibility actions in one observed window. Name each control by a current element_token, or by the exact role and label the window shows, both together; never secrets. A named control is looked up on a fresh read just before its input, so a sequence can go on into a dialog that opens on the way. A step can drag: x, y, to_x and to_y in window screenshot pixels. A click or key that only opens, closes or saves something needs expect \"delivered\". Each step needs its own permission and fresh verification. Stops at the first failed check, and at a name that matches no control or two, and says which steps ran. Returns typed outcomes and changed controls only, without field values or images.";

/// Whether a step names its control by role and label.
pub fn is_named(step: &Value) -> bool {
    step.has("role") || step.has("label")
}

/// The oldest version of `computer.step` that takes every step of the sequence `args`.
pub fn step_version(args: &Value) -> i64 {
    let newer = |step: &Value| is_named(step) || step.text("action") == Some("drag") || step.text("expect") == Some("delivered");
    if args.list("steps").iter().any(newer) { STEP_VERSION } else { 1 }
}

/// Refuses unless the three tools a sequence is made of are all allowed in this turn. `allowed` says why not.
pub fn require_sequence_access(allowed: impl Fn(&str) -> Result<()>, remote: bool) -> Result<()> {
    for op in ["observe", "act", "sequence"] {
        allowed(&format!("{}computer_{op}", if remote { "node_" } else { "" }))?;
    }
    Ok(())
}

/// The schema of `computer_sequence`, or of `node_computer_sequence`.
pub fn sequence_parameters(remote: bool) -> Value {
    let mut schema = sequence_parameters_v1(remote);
    let items = &mut schema["properties"]["steps"]["items"];
    items["required"] = json!(["action"]);
    let fields = &mut items["properties"];
    fields["action"] = json!({"type": "string", "enum": ACTIONS});
    fields["element_token"] = json!({"type": "string", "minLength": 1, "maxLength": 256, "description": "The control, or name it by role and label."});
    fields["role"] =
        json!({"type": "string", "minLength": 1, "maxLength": 64, "description": "With label: the control's role, exactly as the window shows it."});
    fields["label"] =
        json!({"type": "string", "minLength": 1, "maxLength": 512, "description": "With role: the control's label, exactly as the window shows it."});
    for key in ["x", "y", "to_x", "to_y"] {
        fields[key] = json!({"type": "number", "description": "For drag, in window screenshot pixels."});
    }
    fields["expect"] = json!({"type": "string", "enum": CHECKS, "description": "Required outcome on the target. Text always requires value_matches, and a drag delivered. Use delivered where nothing on the control itself changes. Otherwise defaults to changed."});
    schema
}

/// The schema as version 1 of `computer.step` takes it, which an older paired computer has.
pub fn sequence_parameters_v1(remote: bool) -> Value {
    let step_fields = json!({
        "action": {"type": "string", "enum": ACTIONS[..8]},
        "element_token": {"type": "string", "minLength": 1, "maxLength": 256},
        "text": {"type": "string", "maxLength": 4096},
        "key": {"type": "string", "maxLength": 32},
        "keys": {"type": "array", "items": {"type": "string", "maxLength": 32}, "minItems": 1, "maxItems": 6},
        "delta_x": {"type": "number"},
        "delta_y": {"type": "number"},
        "expect": {"type": "string", "enum": CHECKS[..7], "description": "Required outcome on the target. Text always requires value_matches. Otherwise defaults to changed."},
    });
    let mut required: Vec<Value> = Vec::new();
    let mut properties = Map::new();
    if remote {
        required.push("host".into());
        properties.insert("host".into(), json!({"type": "string"}));
    }
    required.extend(["pid".into(), "window_id".into(), "steps".into()]);
    properties.insert("pid".into(), json!({"type": "integer", "minimum": 1}));
    properties.insert("window_id".into(), json!({"type": "string", "minLength": 1}));
    properties.insert(
        "steps".into(),
        json!({
            "type": "array", "minItems": 1, "maxItems": MAX_STEPS,
            "items": {"type": "object", "additionalProperties": false, "required": ["action", "element_token"], "properties": step_fields},
        }),
    );
    json!({"type": "object", "additionalProperties": false, "required": required, "properties": properties})
}

fn safe_integer(value: &Value) -> Option<i64> {
    js::integer(value).filter(|number| number.unsigned_abs() < (1 << 53))
}

fn valid_key(key: &Value) -> bool {
    key.as_str().is_some_and(|key| !js::trim(key).is_empty() && js::len(key) <= 32 && !key.chars().any(|c| (c as u32) < 0x20))
}

fn invalid_step() -> Error {
    Error::new("Invalid computer step. Use one accessibility token, matching action arguments and a supported outcome.")
}

/// Checks one step with the window it is in, and gives it whole: `{ pid, window_id, …step, expect }`.
pub fn validate_step(step: &Value) -> Result<Value> {
    let (pid, window_id) = (step.at("pid"), step.at("window_id"));
    let window = window_id.as_str();
    if safe_integer(pid).is_none_or(|pid| pid < 1) || window.is_none_or(|window| js::trim(window).is_empty() || js::len(window) > 128) {
        return Err(Error::new("Provide a pid and window_id from the same observation."));
    }
    let mut rest = step.as_object().cloned().unwrap_or_default();
    rest.shift_remove("pid");
    rest.shift_remove("window_id");
    let action = rest.get("action").and_then(Value::as_str);
    let typed = matches!(action, Some("type_text" | "set_value"));
    let drag = action == Some("drag");
    let named = rest.contains_key("role") || rest.contains_key("label");
    let expect = match rest.get("expect") {
        Some(expect) if !expect.is_null() => expect.clone(),
        _ => Value::String(
            if typed {
                "value_matches"
            } else if drag {
                "delivered"
            } else {
                "changed"
            }
            .into(),
        ),
    };
    let mut allowed = vec!["action", "expect"];
    if drag {
        allowed.extend(["x", "y", "to_x", "to_y"]);
    } else if named {
        allowed.extend(["role", "label"]);
    } else {
        allowed.push("element_token");
    }
    if typed {
        allowed.push("text");
    }
    match action {
        Some("press_key") => allowed.push("key"),
        Some("hotkey") => allowed.push("keys"),
        Some("scroll") => allowed.extend(["delta_x", "delta_y"]),
        _ => {}
    }
    let token = rest.get("element_token").and_then(Value::as_str);
    let text = rest.get("text");
    let keys = rest.get("keys");
    let finite = |key: &str| rest.get(key).is_none_or(Value::is_number);
    let words = |key: &str, most: usize| rest.get(key).and_then(Value::as_str).is_some_and(|word| !js::trim(word).is_empty() && js::len(word) <= most);
    let target = if drag {
        ["x", "y", "to_x", "to_y"].iter().all(|key| rest.get(*key).is_some_and(Value::is_number))
    } else if named {
        words("role", 64) && words("label", 512)
    } else {
        token.is_some_and(|token| !js::trim(token).is_empty() && js::len(token) <= 256)
    };
    let bad = action.is_none_or(|action| !ACTIONS.contains(&action))
        || rest.keys().any(|key| !allowed.contains(&key.as_str()))
        || !target
        || !expect.as_str().is_some_and(|expect| CHECKS.contains(&expect))
        || typed != (expect.as_str() == Some("value_matches"))
        || (drag && expect.as_str() != Some("delivered"))
        || (typed
            && match text.and_then(Value::as_str) {
                None => true,
                Some(text) => js::len(text) > 4096 || (text.is_empty() && action == Some("type_text")),
            })
        || (action == Some("press_key") && !rest.get("key").is_some_and(valid_key))
        || (action == Some("hotkey") && !keys.and_then(Value::as_array).is_some_and(|keys| !keys.is_empty() && keys.len() <= 6 && keys.iter().all(valid_key)))
        || !finite("delta_x")
        || !finite("delta_y");
    if bad {
        return Err(invalid_step());
    }
    let mut out = Map::new();
    out.insert("pid".into(), pid.clone());
    out.insert("window_id".into(), window_id.clone());
    out.extend(rest);
    out.insert("expect".into(), expect);
    Ok(Value::Object(out))
}

/// Runs the steps one by one, each through `execute(step, number, count)`, and stops at the first that doesn't verify. Every step is
/// checked before the first one runs.
pub async fn run_sequence<F, Fut>(args: &Value, mut execute: F) -> Result<Value>
where
    F: FnMut(Value, usize, usize) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    let steps = args.at("steps").as_array();
    let extra = args.as_object().is_none_or(|fields| fields.keys().any(|key| !["pid", "window_id", "steps"].contains(&key.as_str())));
    let Some(steps) = steps.filter(|steps| !extra && !steps.is_empty() && steps.len() <= MAX_STEPS) else {
        return Err(Error::new(format!("Provide 1 to {MAX_STEPS} computer steps for one window.")));
    };
    let mut plan = Vec::with_capacity(steps.len());
    for step in steps {
        let nested = match step {
            Value::Object(fields) => fields.keys().any(|key| !STEP_FIELDS.contains(&key.as_str())),
            Value::Array(items) => !items.is_empty(),
            other => !json::truthy(other),
        };
        if nested {
            return Err(Error::new("Invalid computer step. Use tokens from the same window."));
        }
        let mut whole = Map::new();
        whole.insert("pid".into(), args.at("pid").clone());
        whole.insert("window_id".into(), args.at("window_id").clone());
        if let Value::Object(fields) = step {
            whole.extend(fields.clone());
        }
        plan.push(validate_step(&Value::Object(whole))?);
    }
    let count = plan.len();
    let mut results: Vec<Value> = Vec::new();
    for step in plan {
        let expect = step.at("expect").clone();
        let result = match execute(step, results.len() + 1, count).await {
            Ok(result) => result,
            Err(error) if error.message().ends_with(NOT_SENT) => {
                json!({"outcome": expect, "verified": false, "changes": [], "reason": "not_run", "message": error.message()})
            }
            Err(error) => return Err(error),
        };
        let verified = result.yes("verified") && result.at("outcome") == &expect;
        results.push(result);
        if !verified {
            return Ok(json!({"ok": false, "stoppedAt": results.len(), "results": results}));
        }
    }
    Ok(json!({"ok": true, "results": results}))
}

/// Whether any of what a person sees of a control differs.
fn changed(a: &Node, b: &Node) -> bool {
    a.role != b.role
        || a.title != b.title
        || a.focused != b.focused
        || a.enabled != b.enabled
        || a.checked != b.checked
        || a.value != b.value
        || a.selected != b.selected
}

fn identity(node: &Node) -> (bool, u64, String) {
    match node.index {
        Some(index) => (true, index.to_bits(), String::new()),
        None => (false, 0, node.token.clone()),
    }
}

/// The index in `hay` at or after `from` where `needle` is, in UTF-16 units.
fn find_units(hay: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if from > hay.len() {
        return None;
    }
    if needle.is_empty() {
        return Some(from);
    }
    (from..=hay.len().checked_sub(needle.len())?).find(|at| &hay[*at..*at + needle.len()] == needle)
}

/// Whether typing `text` into a control with `before` made it `after`: the exact text at one place, the rest as it was.
fn inserted_at_one_caret(before: &str, after: &str, text: &str) -> bool {
    let (before, after, text): (Vec<u16>, Vec<u16>, Vec<u16>) =
        (before.encode_utf16().collect(), after.encode_utf16().collect(), text.encode_utf16().collect());
    if after.len() != before.len() + text.len() {
        return false;
    }
    let mut first = 0;
    while first < before.len() && before[first] == after[first] {
        first += 1;
    }
    // A repeated prefix can put the first mismatch past the insertion. Require the unchanged suffix and the exact text at one caret.
    let mut end = before.len();
    while end > 0 && before[end - 1] == after[end - 1 + text.len()] {
        end -= 1;
    }
    find_units(&after, &text, end).is_some_and(|at| at <= first)
}

/// What a step did, from the window before and after it: `{ outcome, verified, changes, truncated? }`. Values and labels are only
/// compared, never output; a secure field is not named at all.
pub fn verify_outcome(step: &Value, before: &[Node], after: &[Node], target: &Node, current: Option<&Node>) -> Value {
    let mut prior: indexmap::IndexMap<(bool, u64, String), &Node> = before.iter().map(|node| (identity(node), node)).collect();
    let mut changes: Vec<Value> = Vec::new();
    let mut truncated = false;
    let mut add = |node: &Node, change: &str| {
        if node.secure {
            return;
        }
        if changes.len() >= 24 {
            truncated = true;
            return;
        }
        let mut entry = Map::new();
        entry.insert("change".into(), change.into());
        entry.insert("element_token".into(), node.token.clone().into());
        if let Some(role) = &node.role {
            entry.insert("role".into(), role.clone().into());
        }
        entry.insert("focused".into(), node.focused.into());
        for (key, value) in [("enabled", node.enabled), ("checked", node.checked), ("selected", node.selected)] {
            if let Some(value) = value {
                entry.insert(key.into(), value.into());
            }
        }
        changes.push(Value::Object(entry));
    };
    for node in after {
        match prior.shift_remove(&identity(node)) {
            None => add(node, "added"),
            Some(old) if !old.secure && changed(old, node) => add(node, "updated"),
            Some(_) => {}
        }
    }
    for node in prior.values() {
        add(node, "removed");
    }
    let expect = step.text("expect").unwrap_or_default();
    // Asked only to arrive: the driver said it did, and the window is still the same.
    let mut verified = expect == "delivered";
    if let Some(current) = current.filter(|current| !current.secure && !verified) {
        verified = match expect {
            "focused" => current.focused,
            "enabled" | "disabled" => current.enabled == Some(expect == "enabled"),
            "checked" | "unchecked" => current.checked == Some(expect == "checked"),
            "changed" => changed(target, current),
            "value_matches" => {
                let text = step.text("text").unwrap_or_default();
                current.value.as_deref() == step.text("text")
                    || (step.text("action") == Some("type_text")
                        && matches!((&target.value, &current.value), (Some(was), Some(now)) if inserted_at_one_caret(was, now, text)))
            }
            _ => false,
        };
    }
    let mut out = Map::new();
    out.insert("outcome".into(), step.at("expect").clone());
    out.insert("verified".into(), verified.into());
    out.insert("changes".into(), Value::Array(changes));
    if truncated {
        out.insert("truncated".into(), true.into());
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_caret_insertion_is_proved_by_its_exact_text() {
        assert!(inserted_at_one_caret("hello world", "hello big world", "big "));
        assert!(inserted_at_one_caret("aa", "aaa", "a"));
        assert!(!inserted_at_one_caret("hello", "hxllo!", "x!"));
        assert!(!inserted_at_one_caret("ab", "xbb", "x"));
    }
}

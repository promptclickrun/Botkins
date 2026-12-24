//! The node host calls ("node-remote-v1"), cut to the shapes the app reads: short names and ids, one of
//! the four exec modes, a rule's pattern and bot, and a conversion's plain choices. The computer checks
//! each again. It follows `nodeArgs` and `convertInput` in `mobile/link-host/methods.mjs`.

use bk_base::{Map, Result, Value, js};

use crate::access::{A, arg, boolean, g, json_len, len, nullish, obj, plain, refusal, s, text, whole};
use crate::checks::{clean, within};
use crate::methods::NODE_METHODS;

const EXEC_MODES: [&str; 4] = ["deny", "allowlist", "ask", "full"];
const CONVERT_KEYS: [&str; 8] = ["nodeName", "jobId", "resume", "sameForAll", "botActions", "sharedProjects", "confirmDelete", "requireConfirmation"];

/// A name of at most 80 characters with no control character, trimmed.
fn name(value: A, sentence: &str) -> Result<Value> {
    match text(value) {
        Some(name) if !js::trim(name).is_empty() && len(js::trim(name)) <= 80 && !name.chars().any(|c| c <= '\u{1f}') => Ok(s(js::trim(name))),
        _ => Err(refusal(sentence)),
    }
}

/// An id: a clean text of at most 200 characters.
fn id(value: A, sentence: &str) -> Result<Value> {
    if clean(value) && text(value).is_some_and(|id| len(id) <= 200) { Ok(value.cloned().unwrap_or(Value::Null)) } else { Err(refusal(sentence)) }
}

/// A conversion's choices: a plain object of bounded size with those keys only, as JSON, so nothing but data reaches the computer.
fn convert_input(value: A) -> Result<Value> {
    if nullish(value) {
        return Ok(Value::Object(Map::new()));
    }
    if !plain(value) || !value.is_some_and(|value| within(value, &CONVERT_KEYS)) {
        return Err(refusal("Check the conversion choices."));
    }
    let value = value.cloned().unwrap_or(Value::Null);
    if json_len(&value) > 64 * 1024 {
        return Err(refusal("Those conversion choices are too large."));
    }
    Ok(value)
}

/// The node host calls, cut to their shapes, or nothing when `method` is not one; `resetVault` takes nothing.
pub fn node_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if method == "resetVault" {
        return Ok(Some(Vec::new()));
    }
    if !NODE_METHODS.contains(&method) {
        return Ok(None);
    }
    let first = arg(args, 0);
    // A text, or a field of an object, that names the thing: the text itself or a field of it.
    let given = |field: &str| {
        if text(first).is_some() {
            first
        } else if plain(first) {
            g(first, field)
        } else {
            None
        }
    };
    Ok(Some(match method {
        "nodeStatus" | "nodeDisconnect" | "nodeConvertInspect" | "nodeConvertStatus" => Vec::new(),
        "nodeSetup" => {
            let given = given("name");
            if nullish(given) || text(given) == Some("") {
                vec![Value::Object(Map::new())]
            } else {
                vec![obj([("name", name(given, "Give this node host a name of up to 80 characters.")?)])]
            }
        }
        "nodeRename" => vec![name(first, "Give this node host a name of up to 80 characters.")?],
        "nodePause" | "nodeSetWholeComputer" => {
            let Some(on) = boolean(first) else { return Err(refusal("Choose on or off.")) };
            vec![Value::Bool(on)]
        }
        "nodeSetExecMode" => {
            if !text(first).is_some_and(|mode| EXEC_MODES.contains(&mode)) {
                return Err(refusal("Choose deny, allowlist, ask or full."));
            }
            vec![args[0].clone()]
        }
        "nodeAddAllowlistRule" => {
            let pattern = text(g(first, "pattern")).filter(|pattern| plain(first) && !js::trim(pattern).is_empty() && len(pattern) <= 240);
            let Some(pattern) = pattern else { return Err(refusal("Give the rule a command pattern of up to 240 characters.")) };
            let mut rule = Map::new();
            rule.insert("pattern".into(), s(pattern));
            if let Some(bot) = g(first, "botId").filter(|bot| !bot.is_null()) {
                let bot = id(Some(bot), "Choose a bot for the rule.")?;
                rule.insert("botId".into(), s(js::head(bot.as_str().unwrap_or_default(), 160)));
            }
            vec![Value::Object(rule)]
        }
        // No id takes them all away, as the window's "Remove all" and "Revoke all" do.
        "nodeRemoveAllowlistRule" | "nodeRevokeGrant" => {
            if nullish(first) {
                Vec::new()
            } else {
                vec![id(first, "That no longer exists.")?]
            }
        }
        "nodeAuditLog" => {
            if nullish(first) {
                Vec::new()
            } else if whole(first, 1.0, 1000.0) {
                vec![args[0].clone()]
            } else {
                return Err(refusal("Choose 1 to 1,000 entries."));
            }
        }
        "nodeShareProject" => {
            let share = arg(args, 1);
            if share.is_some() && boolean(share).is_none() {
                return Err(refusal("Choose on or off."));
            }
            vec![id(first, "Choose a project.")?, Value::Bool(share != Some(&Value::Bool(false)))]
        }
        "nodeConvertUndo" => {
            let snapshot = given("snapshotId");
            if nullish(snapshot) { vec![Value::Object(Map::new())] } else { vec![obj([("snapshotId", id(snapshot, "That snapshot no longer exists.")?)])] }
        }
        "nodeConvertPlan" | "nodeConvertRun" => vec![convert_input(first)?],
        _ => return Ok(None),
    }))
}

//! Standalone hooks ("hooks.*" and the Market's hook calls), cut to their shape. The computer checks
//! each field again; these are the shapes. It follows `hookArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, boolean, g, len, number, plain, refusal, s, text};
use crate::checks::{clean, re, within};

static HOOK_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9a-f-]{36}$"));
static LINE_BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"[\x00\r\n]"));

const HOOK_FIELDS: [&str; 8] = ["name", "description", "event", "command", "conditions", "bots", "timeoutSec", "enabled"];

/// A text of one line, at most 300 characters.
fn one_line(value: &Value) -> bool {
    value.as_str().is_some_and(|value| len(value) <= 300 && !LINE_BREAK.is_match(value))
}

/// A list of up to 20 patterns of one line each.
fn patterns(items: A) -> Result<Option<Value>> {
    let Some(items) = items else { return Ok(None) };
    let fine = items.as_array().is_some_and(|items| {
        items.len() <= 20 && items.iter().all(|item| item.as_str().is_some_and(|item| !item.is_empty() && len(item) <= 200 && !LINE_BREAK.is_match(item)))
    });
    if fine { Ok(Some(items.clone())) } else { Err(refusal("Give up to 20 patterns of one line each.")) }
}

/// "all", or the ids of 1 to 200 bots.
fn bots_field(bots: &Value) -> Result<Value> {
    let fine = bots.as_str() == Some("all")
        || bots
            .as_array()
            .is_some_and(|ids| !ids.is_empty() && ids.len() <= 200 && ids.iter().all(|id| clean(Some(id)) && id.as_str().is_some_and(|id| len(id) <= 200)));
    if fine { Ok(bots.clone()) } else { Err(refusal("Choose which bot runs the hook, or all bots.")) }
}

fn hook_fields(value: A, partial: bool) -> Result<Value> {
    if !plain(value) || !value.is_some_and(|value| within(value, &HOOK_FIELDS)) {
        return Err(refusal("Check the hook."));
    }
    let mut out = Map::new();
    for key in ["name", "description", "event"] {
        let Some(field) = g(value, key) else { continue };
        if key == "description" && (field.is_null() || field.as_str() == Some("")) {
            out.insert(key.into(), Value::Null);
            continue;
        }
        if !one_line(field) {
            return Err(refusal(&format!("Check the hook's {key}.")));
        }
        out.insert(key.into(), field.clone());
    }
    if let Some(command) = g(value, "command") {
        if !command.as_str().is_some_and(|command| !js::trim(command).is_empty() && len(command) <= 4000 && !command.contains('\0')) {
            return Err(refusal("Give the hook a command of up to 4,000 characters."));
        }
        out.insert("command".into(), command.clone());
    }
    if let Some(conditions) = g(value, "conditions") {
        if conditions.is_null() {
            out.insert("conditions".into(), Value::Null);
        } else {
            if !within(conditions, &["tools", "files"]) || !conditions.is_object() {
                return Err(refusal("Conditions are tools and files."));
            }
            let tools = patterns(g(Some(conditions), "tools"))?;
            let files = patterns(g(Some(conditions), "files"))?;
            let mut found = Map::new();
            if let Some(tools) = tools {
                found.insert("tools".into(), tools);
            }
            if let Some(files) = files {
                found.insert("files".into(), files);
            }
            out.insert("conditions".into(), Value::Object(found));
        }
    }
    if let Some(bots) = g(value, "bots") {
        out.insert("bots".into(), bots_field(bots)?);
    }
    if let Some(timeout) = g(value, "timeoutSec") {
        if !number(Some(timeout)).is_some_and(|seconds| (0.25..=30.0).contains(&seconds)) {
            return Err(refusal("A hook's time limit is 0.25 to 30 seconds."));
        }
        out.insert("timeoutSec".into(), timeout.clone());
    }
    if let Some(enabled) = g(value, "enabled") {
        let Some(enabled) = boolean(Some(enabled)) else { return Err(refusal("Check the hook.")) };
        out.insert("enabled".into(), Value::Bool(enabled));
    }
    let whole = out.contains_key("name") && out.contains_key("event") && out.contains_key("command");
    if !partial && !whole {
        return Err(refusal("A hook needs a name, an event and a command."));
    }
    Ok(Value::Object(out))
}

fn hook_id(value: A) -> Result<Value> {
    if !clean(value) || text(value).is_none_or(|id| len(id) > 100) {
        return Err(refusal("That hook can't be found."));
    }
    Ok(value.cloned().unwrap_or(Value::Null))
}

/// The arguments of a `hooks.*` or `market.hook*` call, cut to its shape. Any other call goes through as it came.
pub fn hook_args(method: &str, args: &[Value]) -> Result<Vec<Value>> {
    let first = arg(args, 0);
    Ok(match method {
        "hooks.list" => Vec::new(),
        "hooks.create" => {
            if args.len() != 1 {
                return Err(refusal("Check the hook."));
            }
            vec![hook_fields(first, false)?]
        }
        "hooks.update" => {
            if args.len() != 2 {
                return Err(refusal("Check the hook."));
            }
            vec![hook_id(first)?, hook_fields(arg(args, 1), true)?]
        }
        "hooks.setEnabled" => {
            let Some(on) = boolean(arg(args, 1)).filter(|_| args.len() == 2) else { return Err(refusal("Turn the hook on or off.")) };
            vec![hook_id(first)?, Value::Bool(on)]
        }
        "hooks.remove" | "hooks.test" => {
            if args.len() != 1 {
                return Err(refusal("Choose a hook."));
            }
            vec![hook_id(first)?]
        }
        "hooks.runs" => {
            if args.is_empty() || args.len() > 2 {
                return Err(refusal("Choose a hook."));
            }
            let id = hook_id(first)?;
            match arg(args, 1) {
                None => vec![id],
                // Not a number, or zero, takes the most: `Math.floor(Number(x)) || 50`.
                Some(limit) => {
                    let floor = js::to_number(limit).floor();
                    let floor = if floor.is_nan() || floor == 0.0 { 50.0 } else { floor };
                    vec![id, crate::access::num(floor.clamp(1.0, 50.0))]
                }
            }
        }
        "market.hookPreview" => {
            if args.len() != 1 || !clean(first) || text(first).is_none_or(|id| len(id) > 300) {
                return Err(refusal("Choose a hook from Market."));
            }
            vec![args[0].clone()]
        }
        "market.hookInstall" => {
            let empty = Value::Object(Map::new());
            let options = arg(args, 1).unwrap_or(&empty);
            let fine = !args.is_empty()
                && args.len() <= 2
                && text(first).is_some_and(|token| HOOK_ID.is_match(token))
                && options.is_object()
                && within(options, &["bots", "enabled"]);
            if !fine {
                return Err(refusal("Open the hook's review again before installing."));
            }
            let mut out = Map::new();
            if let Some(bots) = g(Some(options), "bots") {
                out.insert("bots".into(), bots_field(bots)?);
            }
            if let Some(enabled) = g(Some(options), "enabled") {
                let Some(enabled) = boolean(Some(enabled)) else { return Err(refusal("Check the hook.")) };
                out.insert("enabled".into(), Value::Bool(enabled));
            }
            vec![s(text(first).unwrap_or_default()), Value::Object(out)]
        }
        _ => args.to_vec(),
    })
}

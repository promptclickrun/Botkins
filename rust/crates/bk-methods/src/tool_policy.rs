//! The calls that read and set what a bot, the computer, a routine or a space may use: tool policies and
//! tool scopes. It follows the `botTools` to `setSpaceToolScope` branches of `remoteArgs` in
//! `mobile/link-host/methods.mjs`.

use bk_base::{Result, Value, js};

use crate::access::{A, arg, g, len, nullish, obj, refusal, s, text};
use crate::checks::clean;

const SETTINGS: [&str; 4] = ["always", "deferred", "off", "default"];

/// A setting of a tool: nothing (null) or one of four words.
fn setting_fine(setting: A) -> bool {
    setting == Some(&Value::Null) || text(setting).is_some_and(|setting| SETTINGS.contains(&setting))
}

/// A clean id of at most `max` characters, trimmed when `trim` says so.
fn short(value: A, max: usize) -> bool {
    clean(value) && text(value).is_some_and(|value| len(value) <= max)
}

fn trimmed(value: A) -> Value {
    s(js::trim(text(value).unwrap_or_default()))
}

/// The tool policy and tool scope calls, cut to their shapes, or nothing when `method` is not one.
pub fn tool_policy_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    let first = arg(args, 0);
    Ok(Some(match method {
        "botTools" => {
            if args.len() != 1 || !clean(first) {
                return Err(refusal("Choose a bot."));
            }
            vec![args[0].clone()]
        }
        "setBotToolPolicy" => {
            let (bot, target, setting, options) = (first, arg(args, 1), arg(args, 2), arg(args, 3));
            if !(3..=4).contains(&args.len()) || !clean(bot) || !short(target, 120) {
                return Err(refusal("Choose a bot, a tool or family, and a setting."));
            }
            if !setting_fine(setting) {
                return Err(refusal("Choose always, deferred, or off."));
            }
            let Some(options) = options else { return Ok(Some(vec![args[0].clone(), args[1].clone(), args[2].clone()])) };
            let scope = g(Some(options), "scope");
            let stray = options.as_object().is_some_and(|map| map.keys().any(|key| key != "scope"));
            if !options.is_object() || stray || scope.is_some_and(|scope| !matches!(scope.as_str(), Some("family" | "tool"))) {
                return Err(refusal("Invalid tool policy options."));
            }
            vec![
                args[0].clone(),
                args[1].clone(),
                args[2].clone(),
                scope.map_or_else(|| Value::Object(Default::default()), |scope| obj([("scope", scope.clone())])),
            ]
        }
        "hostToolPolicy" => {
            if args.is_empty() || nullish(first) {
                return Ok(Some(Vec::new()));
            }
            if args.len() != 1 || !short(first, 80) {
                return Err(refusal("Choose a tool family."));
            }
            vec![trimmed(first)]
        }
        "setHostToolPolicy" => {
            let (family, setting) = (first, arg(args, 1));
            if args.len() != 2 || !short(family, 80) {
                return Err(refusal("Choose a tool family and a setting."));
            }
            if !setting_fine(setting) {
                return Err(refusal("Choose always, deferred, off, or default."));
            }
            vec![trimmed(family), args[1].clone()]
        }
        "permissionsOverview" => {
            if !args.is_empty() {
                return Err(refusal("permissionsOverview takes no arguments."));
            }
            Vec::new()
        }
        "routineToolScopes" | "spaceToolScopes" => {
            if args.is_empty() || nullish(first) {
                return Ok(Some(Vec::new()));
            }
            if args.len() != 1 || !short(first, 160) {
                return Err(refusal(if method == "routineToolScopes" { "Choose a routine." } else { "Choose a Space." }));
            }
            vec![trimmed(first)]
        }
        "setRoutineToolScope" | "setSpaceToolScope" => {
            let (owner, target, level) = (first, arg(args, 1), arg(args, 2));
            if args.len() != 3 || !short(owner, 160) || !short(target, 100) {
                return Err(refusal(if method == "setRoutineToolScope" {
                    "Choose a routine, connector, and scope."
                } else {
                    "Choose a Space, connector, and scope."
                }));
            }
            // `String(level).trim().toLowerCase()` of whatever came, a missing one included.
            let word = level.map_or_else(|| "undefined".to_owned(), |level| js::trim(&js::string(level)).to_lowercase());
            let inherit = level == Some(&Value::Null);
            if !inherit && !["inherit", "off", "read", "write"].contains(&word.as_str()) {
                return Err(refusal("Choose inherit, off, read, or write."));
            }
            vec![trimmed(owner), trimmed(target), s(if inherit { "inherit" } else { &word })]
        }
        _ => return Ok(None),
    }))
}

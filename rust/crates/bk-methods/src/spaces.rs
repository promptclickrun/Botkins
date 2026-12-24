//! The space calls ("spaces-v1"), cut to their shape: ids as short strings, names and sentences of a
//! bounded length, an app panel's state as a small plain object. It follows `spaceArgs` in
//! `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, json_len, len, nullish, plain, refusal, s, text, yes};
use crate::checks::re;
use crate::methods::{PANEL_STARTS, SPACE_METHODS, space_sizes};

static VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"^v[1-9][0-9]*$"));

/// An id: a text of 1 to 200 characters with no NUL. A refusal says the thing no longer exists.
fn id(value: A, what: &str) -> Result<Value> {
    match text(value) {
        Some(id) if !id.is_empty() && len(id) <= 200 && !id.contains('\0') => Ok(s(id)),
        _ => Err(refusal(&format!("This {what} no longer exists."))),
    }
}

/// An id that may be missing or null.
fn optional(value: A, what: &str) -> Result<Value> {
    if nullish(value) { Ok(Value::Null) } else { id(value, what) }
}

/// Words that say something, trimmed, of at most `limit` characters.
fn words(value: A, limit: usize, sentence: &str) -> Result<Value> {
    match text(value).map(js::trim) {
        Some(words) if !words.is_empty() && len(words) <= limit => Ok(s(words)),
        _ => Err(refusal(sentence)),
    }
}

/// A refresh schedule: five cron fields and a time zone.
fn refresh_fine(refresh: &Value) -> bool {
    let cron = text(g(Some(refresh), "cron"));
    let zone = text(g(Some(refresh), "timezone"));
    let fields = cron.map(|cron| js::trim(cron).split(js::is_space).filter(|field| !field.is_empty()).count());
    // `"".split(/\s+/)` has one item, so a blank schedule never has five fields either way.
    fields == Some(5) && cron.is_some_and(|cron| len(cron) <= 160) && zone.is_some_and(|zone| len(zone) <= 80)
}

/// The space calls, cut to their shapes, or nothing when `method` is not one.
pub fn space_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !SPACE_METHODS.contains(&method) {
        return Ok(None);
    }
    let object = arg(args, 0).filter(|object| plain(Some(object)));
    let (first, second) = (arg(args, 0), arg(args, 1));
    Ok(Some(match method {
        "spaces.read" | "spaces.remove" => vec![id(first, "space")?],
        "spaces.create" => {
            let name = words(g(object, "name"), space_sizes::NAME, "Give the space a name of up to 40 characters.")?;
            vec![crate::access::obj([("name", name)])]
        }
        "spaces.rename" => vec![id(first, "space")?, words(second, space_sizes::NAME, "Give the space a name of up to 40 characters.")?],
        "spaces.setProject" => vec![id(first, "space")?, optional(second, "project")?],
        "spaces.setPanelProject" => vec![id(first, "panel")?, optional(second, "project")?],
        "spaces.newPanel" => {
            let refresh = g(object, "refresh");
            let start = g(object, "start");
            if start.is_some_and(|start| !start.as_str().is_some_and(|start| PANEL_STARTS.contains(&start))) {
                return Err(refusal("Choose what the panel starts from."));
            }
            // A schedule that is an empty object or an array fails the same way as any other that is not whole.
            if refresh.is_some_and(|refresh| !refresh_fine(refresh)) {
                return Err(refusal("That refresh schedule can't be used."));
            }
            let mut out = Map::new();
            out.insert("spaceId".into(), id(g(object, "spaceId"), "space")?);
            if yes(g(object, "standalone")) {
                out.insert("standalone".into(), Value::Bool(true));
            }
            out.insert("botId".into(), id(g(object, "botId"), "bot")?);
            out.insert("prompt".into(), words(g(object, "prompt"), space_sizes::PROMPT, "Say what the panel should show.")?);
            if let Some(start) = start {
                out.insert("start".into(), start.clone());
            }
            if let Some(refresh) = refresh {
                let cron = text(g(Some(refresh), "cron")).map_or("", js::trim);
                out.insert(
                    "refresh".into(),
                    crate::access::obj([("cron", s(cron)), ("timezone", g(Some(refresh), "timezone").cloned().unwrap_or(Value::Null))]),
                );
            }
            // The new panel's project. The owner's to say (team.mjs refuses it from a member).
            if let Some(project) = g(object, "projectId").filter(|project| !project.is_null()) {
                out.insert("projectId".into(), id(Some(project), "project")?);
            }
            vec![Value::Object(out)]
        }
        "spaces.ask" => {
            let mut out = Map::new();
            out.insert("spaceId".into(), id(g(object, "spaceId"), "space")?);
            out.insert("botId".into(), id(g(object, "botId"), "bot")?);
            out.insert("text".into(), words(g(object, "text"), space_sizes::PROMPT, "Write what you want to ask.")?);
            if let Some(panel) = g(object, "panelId") {
                out.insert("panelId".into(), id(Some(panel), "panel")?);
            }
            vec![Value::Object(out)]
        }
        "spaces.movePanel" => {
            let to = second.filter(|to| plain(Some(to)));
            let panel = id(first, "panel")?;
            let mut out = Map::new();
            out.insert("spaceId".into(), id(g(to, "spaceId"), "space")?);
            out.insert("before".into(), optional(g(to, "before"), "panel")?);
            if yes(g(to, "standalone")) {
                out.insert("standalone".into(), Value::Bool(true));
            }
            vec![panel, Value::Object(out)]
        }
        "spaces.patchState" => {
            let Some(patch) = second.filter(|patch| plain(Some(patch))) else { return Err(refusal("That change can't be saved.")) };
            let keys = patch.as_object().map(|map| map.keys().collect::<Vec<_>>()).unwrap_or_default();
            if keys.len() > space_sizes::STATE_KEYS
                || json_len(patch) > space_sizes::STATE
                || keys.iter().any(|key| key.as_str() == "__proto__" || len(key) > 200)
            {
                return Err(refusal("That change is too large to save."));
            }
            let label = text(arg(args, 2)).filter(|label| !js::trim(label).is_empty()).map(|label| {
                let one_space = js::trim(label).split(js::is_space).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
                js::head(&one_space, space_sizes::LABEL).to_owned()
            });
            let mut out = vec![id(first, "panel")?, patch.clone()];
            out.extend(label.map(Value::String));
            out
        }
        "spaces.note" => vec![id(first, "panel")?, words(second, space_sizes::NOTE, "A note has up to 2,000 characters.")?],
        "spaces.removeNote" => vec![id(first, "panel")?, id(second, "note")?],
        "spaces.dbQuery" | "spaces.dbExec" => {
            let panel = id(first, "panel")?;
            let sql = text(second).filter(|sql| !js::trim(sql).is_empty() && len(sql) <= 16384 && !sql.contains('\0'));
            let Some(sql) = sql else { return Err(refusal("Invalid SQL statement.")) };
            let params = arg(args, 2);
            if nullish(params) {
                return Ok(Some(vec![panel, s(sql)]));
            }
            let Some(params) = params.filter(|params| params.is_object() || params.is_array()) else {
                return Err(refusal("SQL parameters must be an array or object."));
            };
            if json_len(params) > 4 * 1024 * 1024 {
                return Err(refusal("SQL parameters exceed size limit."));
            }
            vec![panel, s(sql), params.clone()]
        }
        "spaces.versions" | "spaces.exportSnapshot" => vec![id(first, "panel")?],
        "spaces.rollback" => {
            let panel = id(first, "panel")?;
            if !text(second).is_some_and(|version| VERSION.is_match(version)) {
                return Err(refusal("Invalid panel version."));
            }
            vec![panel, args[1].clone()]
        }
        _ => return Ok(None),
    }))
}

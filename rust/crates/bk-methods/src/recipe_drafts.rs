//! Card Studio's owner review: the arguments of the three draft calls (`recipeDraftArgs` of `recipe-drafts.mjs`).

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, has, len, own_fields, refusal, s, text};
use crate::checks::re;

/// The most a recipe's JSON may be, in bytes.
const MAX_RECIPE_BYTES: usize = 96 * 1024;
static RECIPE_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,31}/[a-z0-9][a-z0-9-]{0,63}$"));
static DRAFT_TOKEN: LazyLock<Regex> = LazyLock::new(|| re(r"^draft_[A-Za-z0-9_-]{32}$"));
static SHA256: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-f0-9]{64}$"));
static BOT_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9A-Za-z_.-]{1,128}$"));

fn selection(value: A) -> Result<Value> {
    let keys = ["source", "event", "workflowId"];
    let fine = value.is_some_and(|value| {
        value.as_object().is_some_and(|map| {
            map.len() == 3 && keys.iter().all(|key| map.get(*key).and_then(Value::as_str).is_some_and(|text| !text.is_empty() && len(text) <= 128))
        })
    });
    if !fine {
        return Err(refusal("Choose a button and a workflow from this review."));
    }
    let value = value.unwrap_or(&Value::Null);
    Ok(crate::access::obj([("source", value["source"].clone()), ("event", value["event"].clone()), ("workflowId", value["workflowId"].clone())]))
}

/// The usage guidance and the bots a recipe is installed for.
fn recipe_preferences(options: A) -> Result<Map> {
    let usage = g(options, "usage");
    if usage.is_some_and(|usage| !usage.is_null()) && !text(usage).is_some_and(|usage| len(usage) <= 2000 && !usage.contains('\0')) {
        return Err(refusal("Give usage guidance of up to 2000 characters."));
    }
    let bots = g(options, "botIds").cloned().unwrap_or(Value::Array(Vec::new()));
    let fine = bots.as_array().is_some_and(|bots| bots.len() <= 256 && bots.iter().all(|id| id.as_str().is_some_and(|id| BOT_ID.is_match(id))));
    if !fine {
        return Err(refusal("Choose bots on this computer."));
    }
    let mut ids: Vec<Value> = Vec::new();
    for id in bots.as_array().into_iter().flatten() {
        if !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    let mut out = Map::new();
    let usage = text(usage).map(js::trim).filter(|usage| !usage.is_empty());
    out.insert("usage".into(), usage.map_or(Value::Null, s));
    out.insert("botIds".into(), Value::Array(ids));
    Ok(out)
}

/// The arguments of a Card Studio draft call, cut to their shape.
pub fn recipe_draft_args(method: &str, args: &[Value]) -> Result<Vec<Value>> {
    let value = arg(args, 0);
    match method {
        "market.recipeDraftPreview" => {
            if args.len() != 1 || !text(value).is_some_and(|value| !js::trim(value).is_empty() && value.len() <= MAX_RECIPE_BYTES) {
                return Err(refusal("Choose a recipe JSON file of up to 96 KiB."));
            }
            Ok(vec![args[0].clone()])
        }
        "market.recipeDraftExport" => {
            let named = text(value).is_some_and(|value| RECIPE_ID.is_match(&if value.contains('/') { value.to_owned() } else { format!("botkins/{value}") }));
            if args.len() != 1 || !named {
                return Err(refusal("Choose a valid recipe to export."));
            }
            Ok(vec![args[0].clone()])
        }
        "market.recipeDraftInstall" => {
            if args.len() > 2 || !text(value).is_some_and(|value| DRAFT_TOKEN.is_match(value)) {
                return Err(refusal("Review the recipe before installing it."));
            }
            let options = args.get(1).cloned().or_else(|| Some(Value::Object(Map::new())));
            let Some(fields) = options.as_ref().filter(|options| options.is_object()).map(own_fields) else {
                return Err(refusal("Check the recipe install options."));
            };
            if fields.keys().any(|key| !matches!(key.as_str(), "usage" | "botIds" | "ifMatch" | "workflow")) {
                return Err(refusal("Check the recipe install options."));
            }
            let if_match = fields.get("ifMatch");
            if if_match.is_some_and(|if_match| !if_match.as_str().is_some_and(|if_match| SHA256.is_match(if_match))) {
                return Err(refusal("Review the recipe again before replacing it."));
            }
            let mut out = recipe_preferences(options.as_ref())?;
            if let Some(if_match) = if_match.filter(|if_match| bk_base::json::truthy(if_match)) {
                out.insert("ifMatch".into(), if_match.clone());
            }
            if has(options.as_ref(), "workflow") {
                out.insert("workflow".into(), selection(fields.get("workflow"))?);
            }
            Ok(vec![args[0].clone(), Value::Object(out)])
        }
        _ => Err(refusal("Unknown recipe draft call.")),
    }
}

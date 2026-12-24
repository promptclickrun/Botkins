//! Owner relationships graph calls ("people-graph-v1"), validated to bounded shapes. It follows
//! `peopleArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, len, nullish, num, plain, refusal, s, text, yes};
use crate::checks::re;
use crate::methods::PEOPLE_GRAPH_METHODS;

static SLUG: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,79}$"));
static BOT_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_-]{1,80}$"));
static BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"[\r\n\x00]"));

/// A text of at most `max` characters; missing and null are nothing.
fn opt_string(value: A, max: usize) -> Result<Option<Value>> {
    if nullish(value) {
        return Ok(None);
    }
    match text(value) {
        Some(words) if len(words) <= max => Ok(value.cloned()),
        _ => Err(refusal(&format!("Value must be a string up to {max} characters."))),
    }
}

/// A slug, trimmed and in lower case.
fn req_slug(value: A, label: &str) -> Result<String> {
    let slug = text(value).map(|slug| js::trim(slug).to_lowercase());
    slug.filter(|slug| SLUG.is_match(slug)).ok_or_else(|| refusal(&format!("Invalid {label}.")))
}

/// `person` or `group` (and `all` where allowed), as the person typed it in any case. Missing, null and empty are nothing.
fn opt_kind(value: A, allow_all: bool) -> Result<Option<String>> {
    if nullish(value) || text(value) == Some("") {
        return Ok(None);
    }
    let kind = value.map(|value| js::trim(&js::string(value)).to_lowercase()).unwrap_or_default();
    if kind == "person" || kind == "group" || (allow_all && kind == "all") {
        return Ok(Some(kind));
    }
    Err(refusal("Kind must be \"person\" or \"group\"."))
}

/// A limit: any number-like value from 1 to `max`, cut to a whole number.
fn opt_limit(value: A, max: f64) -> Result<Option<Value>> {
    let Some(value) = value.filter(|value| !value.is_null()) else { return Ok(None) };
    let limit = js::to_number(value);
    if !limit.is_finite() || limit < 1.0 || limit > max {
        return Err(refusal(&format!("Limit must be between 1 and {max}.")));
    }
    Ok(Some(num(limit.floor())))
}

/// A bot's id, trimmed, when one was given (anything but missing, null and empty).
fn opt_bot(value: A, label: &str) -> Result<Option<String>> {
    let Some(value) = value.filter(|value| !value.is_null() && value.as_str() != Some("")) else { return Ok(None) };
    match value.as_str().map(js::trim) {
        Some(id) if BOT_ID.is_match(id) => Ok(Some(id.to_owned())),
        _ => Err(refusal(&format!("Invalid {label}."))),
    }
}

/// An entry's id: text of up to 120 characters on one line, trimmed.
fn entry_id(value: A) -> Result<String> {
    let id = text(value).filter(|id| !js::trim(id).is_empty() && len(js::trim(id)) <= 120 && !BREAK.is_match(id));
    id.map(|id| js::trim(id).to_owned()).ok_or_else(|| refusal("Invalid entryId."))
}

fn put(out: &mut Map, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        out.insert(key.into(), value);
    }
}

fn put_text(out: &mut Map, key: &str, value: Option<String>) {
    put(out, key, value.map(Value::String));
}

/// The relationship graph calls, cut to their shapes, or nothing when `method` is not one.
pub fn people_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !PEOPLE_GRAPH_METHODS.contains(&method) {
        return Ok(None);
    }
    let first = arg(args, 0);
    let first_options = first.filter(|first| plain(Some(first)));
    let kind_or_person = |value: A| opt_kind(value, false).map(|kind| s(&kind.unwrap_or_else(|| "person".to_owned())));
    Ok(Some(match method {
        "peopleList" => {
            let mut opts = Map::new();
            put_text(&mut opts, "kind", opt_kind(g(first_options, "kind"), true)?);
            put(&mut opts, "query", opt_string(g(first_options, "query"), 200)?);
            put_text(&mut opts, "botId", opt_bot(g(first_options, "botId"), "botId")?);
            vec![Value::Object(opts)]
        }
        "peopleRead" => vec![kind_or_person(first)?, s(&req_slug(arg(args, 1), "slug")?)],
        "peopleDelete" => {
            let mut out = vec![kind_or_person(first)?, s(&req_slug(arg(args, 1), "slug")?)];
            let given = arg(args, 2).filter(|given| plain(Some(given)));
            if let Some(bot) = opt_bot(g(given, "botId"), "botId")? {
                out.push(crate::access::obj([("botId", Value::String(bot))]));
            }
            out
        }
        "peopleSearch" => {
            let mut opts = Map::new();
            put(&mut opts, "query", opt_string(g(first_options, "query"), 400)?);
            put_text(&mut opts, "kind", opt_kind(g(first_options, "kind"), true)?);
            put(&mut opts, "limit", opt_limit(g(first_options, "limit"), 50.0)?);
            vec![Value::Object(opts)]
        }
        "peopleSave" => {
            if !plain(first) {
                return Err(refusal("Provide person or group details to save."));
            }
            let mut out = Map::new();
            out.insert("kind".into(), kind_or_person(g(first, "kind"))?);
            if let Some(slug) = g(first, "slug").filter(|slug| !slug.is_null() && slug.as_str() != Some("")) {
                out.insert("slug".into(), s(&req_slug(Some(slug), "slug")?));
            }
            put(&mut out, "name", opt_string(g(first, "name"), 120)?);
            if let Some(aliases) = g(first, "aliases") {
                let Some(aliases) = aliases.as_array().filter(|aliases| aliases.len() <= 24) else {
                    return Err(refusal("Aliases must be an array of up to 24 strings."));
                };
                let kept = aliases.iter().map(|alias| opt_string(Some(alias), 80).map(|alias| alias.unwrap_or_else(|| s("")))).collect::<Result<Vec<_>>>()?;
                out.insert("aliases".into(), Value::Array(kept));
            }
            put(&mut out, "relation", opt_string(g(first, "relation"), 80)?);
            if let Some(child) = g(first, "isChild") {
                out.insert("isChild".into(), Value::Bool(yes(Some(child))));
            }
            put(&mut out, "summary", opt_string(g(first, "summary"), 120)?);
            put(&mut out, "fact", opt_string(g(first, "fact"), 600)?);
            put(&mut out, "replaces", opt_string(g(first, "replaces"), 600)?);
            if let Some(confidence) = g(first, "confidence").filter(|confidence| !confidence.is_null()) {
                let confidence = js::to_number(confidence);
                if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
                    return Err(refusal("Confidence must be between 0 and 1."));
                }
                out.insert("confidence".into(), num(confidence));
            }
            if let Some(sensitivity) = g(first, "sensitivity").filter(|value| !value.is_null() && value.as_str() != Some("")) {
                if !matches!(sensitivity.as_str(), Some("normal" | "sensitive")) {
                    return Err(refusal("Invalid sensitivity."));
                }
                out.insert("sensitivity".into(), sensitivity.clone());
            }
            put_text(&mut out, "botId", opt_bot(g(first, "botId"), "botId")?);
            if let Some(bots) = g(first, "bots") {
                let Some(bots) = bots.as_array().filter(|bots| bots.len() <= 64) else { return Err(refusal("Invalid bots list.")) };
                let mut kept = Vec::new();
                for bot in bots {
                    let id = text(Some(bot)).map(js::trim).filter(|id| BOT_ID.is_match(id));
                    let Some(id) = id else { return Err(refusal("Invalid bot id.")) };
                    kept.push(s(id));
                }
                out.insert("bots".into(), Value::Array(kept));
            }
            vec![Value::Object(out)]
        }
        "peopleMerge" => {
            if !plain(first) {
                return Err(refusal("Provide sourceSlug and targetSlug."));
            }
            let mut out = Map::new();
            out.insert("kind".into(), kind_or_person(g(first, "kind"))?);
            out.insert("sourceSlug".into(), s(&req_slug(g(first, "sourceSlug"), "sourceSlug")?));
            out.insert("targetSlug".into(), s(&req_slug(g(first, "targetSlug"), "targetSlug")?));
            for field in ["botId", "sourceBotId", "targetBotId"] {
                put_text(&mut out, field, opt_bot(g(first, field), field)?);
            }
            vec![Value::Object(out)]
        }
        "peopleForgetFact" => vec![s(&entry_id(first)?)],
        "peopleErase" => {
            if text(first).is_some() {
                return Ok(Some(vec![s(&entry_id(first)?)]));
            }
            if !plain(first) {
                return Err(refusal("Specify an entry id or kind and slug to erase."));
            }
            if let Some(id) = g(first, "id").filter(|id| !id.is_null() && id.as_str() != Some("")) {
                return Ok(Some(vec![crate::access::obj([("id", s(&entry_id(Some(id))?))])]));
            }
            let mut out = Map::new();
            out.insert("kind".into(), kind_or_person(g(first, "kind"))?);
            out.insert("slug".into(), s(&req_slug(g(first, "slug"), "slug")?));
            put_text(&mut out, "botId", opt_bot(g(first, "botId"), "botId")?);
            if yes(g(first, "global")) {
                out.insert("global".into(), Value::Bool(true));
            }
            vec![Value::Object(out)]
        }
        "peopleExplain" => {
            let mut opts = Map::new();
            if let Some(id) = g(first_options, "id").filter(|id| !id.is_null() && id.as_str() != Some("")) {
                opts.insert("id".into(), s(&entry_id(Some(id))?));
            }
            put(&mut opts, "query", opt_string(g(first_options, "query"), 400)?);
            put(&mut opts, "limit", opt_limit(g(first_options, "limit"), 25.0)?);
            vec![Value::Object(opts)]
        }
        _ => return Ok(None),
    }))
}

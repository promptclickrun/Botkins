//! The plugin calls ("plugins-v1", docs/plugins.md), cut to their shape. Ids are opaque: only their
//! length and shape are checked here.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, boolean, g, has, len, obj, plain, refusal, s, text};
use crate::checks::{folder_path, only, plugin_text, re};
use crate::methods::{PLUGIN_METHODS, plugin_limits};

static REVISION: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-f0-9]{64}$"));

/// A plugin's id: text of a sensible length.
pub fn plugin_id(value: A) -> Result<Value> {
    if !plugin_text(value, plugin_limits::ID) {
        return Err(refusal("That plugin can't be found."));
    }
    Ok(value.cloned().unwrap_or(Value::Null))
}

fn revision_of(value: A) -> Result<Option<Value>> {
    let Some(value) = value else { return Ok(None) };
    if !plugin_text(Some(value), plugin_limits::ID) {
        return Err(refusal("That plugin can't be found."));
    }
    Ok(Some(value.clone()))
}

/// What a switch-on or a choice of bots may carry beside its value: nothing, or the revision of the
/// description the person looked at (the installed copy's hash, 64 hex characters), which the app
/// compares with the installed one. Nothing else passes.
fn revision_option(value: A) -> Result<Vec<Value>> {
    if value.is_none_or(Value::is_null) {
        return Ok(Vec::new());
    }
    if !plain(value) || value.and_then(Value::as_object).is_some_and(|map| map.keys().any(|key| key != "revision")) {
        return Err(refusal("Check the plugin request."));
    }
    let Some(revision) = g(value, "revision") else { return Ok(Vec::new()) };
    if !revision.as_str().is_some_and(|revision| REVISION.is_match(revision)) {
        return Err(refusal("Check the plugin request."));
    }
    Ok(vec![obj([("revision", revision.clone())])])
}

/// "all", or bot ids: at least one, at most 200, each once.
pub fn plugin_bots(value: A) -> Result<Value> {
    if text(value) == Some("all") {
        return Ok(s("all"));
    }
    let fine = value
        .and_then(Value::as_array)
        .filter(|bots| !bots.is_empty() && bots.len() <= plugin_limits::BOTS && bots.iter().all(|id| plugin_text(Some(id), plugin_limits::ID)));
    let Some(bots) = fine else { return Err(refusal("Choose which bots use it.")) };
    Ok(Value::Array(unique(bots)))
}

/// `[...new Set(items)]` of texts: each once, in the order first seen.
pub fn unique(items: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for item in items {
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    out
}

/// A plugin's settings: at most 32, each text (4,000 characters at most), a saved credential
/// (`{ $credential: id }`, which the link fills in) or null to clear it. These are the only places in a
/// plugin call that may hold a credential.
fn plugin_values(value: A) -> Result<Value> {
    let sorry = || refusal("Those settings can't be saved.");
    let Some(map) = value.and_then(Value::as_object) else { return Err(sorry()) };
    if map.len() > plugin_limits::VALUES {
        return Err(sorry());
    }
    let mut out = Map::new();
    for (key, item) in map {
        if !plugin_text(Some(&Value::String(key.clone())), plugin_limits::ID) || key == "__proto__" {
            return Err(sorry());
        }
        match item {
            Value::Null => out.insert(key.clone(), Value::Null),
            Value::String(setting) => {
                if len(setting) > plugin_limits::VALUE || setting.contains('\0') {
                    return Err(refusal("A setting is up to 4,000 characters."));
                }
                out.insert(key.clone(), item.clone())
            }
            _ if plain(Some(item)) && only(item, &["$credential"]) && plugin_text(g(Some(item), "$credential"), plugin_limits::ID) => {
                out.insert(key.clone(), obj([("$credential", item["$credential"].clone())]))
            }
            _ => return Err(sorry()),
        };
    }
    Ok(Value::Object(out))
}

/// Whether a saved credential's reference is anywhere in `value`.
pub fn holds_ref(value: &Value, depth: usize) -> bool {
    if depth > 8 {
        return false;
    }
    match value {
        Value::Object(map) => map.contains_key("$credential") || map.values().any(|inner| holds_ref(inner, depth + 1)),
        Value::Array(items) => items.iter().any(|inner| holds_ref(inner, depth + 1)),
        _ => false,
    }
}

/// The arguments of a plugin call, cut to its shape, or nothing when `method` is not one.
pub fn plugin_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !PLUGIN_METHODS.contains(&method) {
        return Ok(None);
    }
    // A saved credential may stand only for a setting's value: nowhere else in a plugin call.
    let rest: Vec<Value> = if method == "plugins.configure" {
        vec![args.first().cloned().unwrap_or(Value::Null)]
    } else if method == "plugins.install" && plain(arg(args, 1)) {
        let mut options = args[1].clone();
        if let Some(map) = options.as_object_mut() {
            map.insert("config".into(), Value::Null);
        }
        let mut rest = vec![args[0].clone(), options];
        rest.extend(args.iter().skip(2).cloned());
        rest
    } else {
        args.to_vec()
    };
    if rest.iter().any(|item| holds_ref(item, 0)) {
        return Err(refusal("A credential can't be used there."));
    }
    let first = arg(args, 0);
    let second_value = if plain(arg(args, 1)) { args[1].clone() } else { Value::Object(Map::new()) };
    let second = Some(&second_value);
    Ok(Some(match method {
        "plugins.marketplaces" | "plugins.refresh" => Vec::new(),
        "plugins.addMarketplace" => {
            let source = text(first).map_or("", js::trim);
            if !plugin_text(Some(&s(source)), plugin_limits::SOURCE) {
                return Err(refusal("Enter owner/repo, a web address or a folder."));
            }
            vec![s(source)]
        }
        "plugins.removeMarketplace" => {
            if !plugin_text(first, plugin_limits::ID) {
                return Err(refusal("That marketplace can't be found."));
            }
            vec![args[0].clone()]
        }
        "plugins.browse" => {
            let query_value = if plain(first) { args[0].clone() } else { Value::Object(Map::new()) };
            let query = Some(&query_value);
            if has(query, "marketplace") && !plugin_text(g(query, "marketplace"), plugin_limits::ID) {
                return Err(refusal("That marketplace can't be found."));
            }
            if has(query, "query") && text(g(query, "query")).is_none_or(|words| len(words) > plugin_limits::QUERY) {
                return Err(refusal("That search is too long."));
            }
            if has(query, "cursor") && !plugin_text(g(query, "cursor"), plugin_limits::ID) {
                return Err(refusal("That list can't be shown."));
            }
            let words = text(g(query, "query")).map_or("", js::trim);
            let mut out = Map::new();
            if let Some(marketplace) = g(query, "marketplace") {
                out.insert("marketplace".into(), marketplace.clone());
            }
            if !words.is_empty() {
                out.insert("query".into(), s(words));
            }
            if let Some(cursor) = g(query, "cursor") {
                out.insert("cursor".into(), cursor.clone());
            }
            vec![Value::Object(out)]
        }
        "plugins.preview" | "plugins.uninstall" => vec![plugin_id(first)?],
        "plugins.update" => {
            let revision = revision_of(g(second, "revision"))?;
            vec![plugin_id(first)?, revision.map_or_else(|| Value::Object(Map::new()), |revision| obj([("revision", revision)]))]
        }
        "plugins.install" => {
            let revision = revision_of(g(second, "revision"))?;
            let id = plugin_id(first)?;
            let mut out = Map::new();
            if let Some(bots) = g(second, "bots") {
                out.insert("bots".into(), plugin_bots(Some(bots))?);
            }
            if let Some(config) = g(second, "config") {
                out.insert("config".into(), plugin_values(Some(config))?);
            }
            if let Some(revision) = revision {
                out.insert("revision".into(), revision);
            }
            vec![id, Value::Object(out)]
        }
        "plugins.addFolder" => {
            if !folder_path(first) {
                return Err(refusal("Choose a folder."));
            }
            vec![args[0].clone()]
        }
        "plugins.configure" => vec![plugin_id(first)?, plugin_values(arg(args, 1))?],
        "plugins.setBots" => {
            let mut out = vec![plugin_id(first)?, plugin_bots(arg(args, 1))?];
            out.extend(revision_option(arg(args, 2))?);
            out
        }
        "plugins.setEnabled" => {
            let Some(enabled) = boolean(arg(args, 1)) else { return Err(refusal("Choose on or off.")) };
            let mut out = vec![plugin_id(first)?, Value::Bool(enabled)];
            out.extend(revision_option(arg(args, 2))?);
            out
        }
        _ => return Ok(None),
    }))
}

//! The portable additions to a version 2 bot template (`mobile/link-host/template-bundle.mjs`).
//!
//! Values are copied by allowlist so installed skills and routine definitions contain only words and a
//! cadence supplied by the author. A device that creates a bot from a template sends the bundle with
//! it, and the link checks it before the app sees it.

use std::collections::HashSet;
use std::sync::LazyLock;

use bk_base::json::{Json, whole};
use bk_base::{Map, Result, Value, js, json, refuse};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

const MAX_ITEMS: usize = 8;
const MAX_BYTES: usize = 64 * 1024;

use crate::checks::re;

static HIDDEN: LazyLock<Regex> = LazyLock::new(|| re(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]"));
/// The names of Object.prototype, lower case, and "prototype": a name that would be a property of every object.
const PROTOTYPE_NAMES: [&str; 13] = [
    "constructor",
    "__definegetter__",
    "__definesetter__",
    "hasownproperty",
    "__lookupgetter__",
    "__lookupsetter__",
    "isprototypeof",
    "propertyisenumerable",
    "tostring",
    "valueof",
    "__proto__",
    "tolocalestring",
    "prototype",
];
static SKILL_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,63}$"));
static DEVICE_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$"));
static TIME: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$"));

fn fields(value: &Value, allowed: &[&str], label: &str) -> Result<()> {
    let Some(map) = value.as_object() else { refuse!("{label} must be an object.") };
    if map.keys().any(|key| !allowed.contains(&key.as_str())) {
        refuse!("{label} has an unknown field.");
    }
    Ok(())
}

fn words(value: &Value, limit: usize, label: &str, multiline: bool) -> Result<String> {
    let Some(text) = value.as_str().filter(|text| !js::trim(text).is_empty() && js::len(text) <= limit) else {
        refuse!("{label} must contain 1 to {limit} characters.");
    };
    let checked = if multiline { text.replace(['\t', '\n'], "") } else { text.to_owned() };
    if HIDDEN.is_match(&checked) {
        refuse!("{label} contains a control or invisible character.");
    }
    Ok(js::trim(text).to_owned())
}

fn skill(value: &Value) -> Result<Value> {
    fields(value, &["name", "description", "instructions"], "Bundled skill")?;
    let name = value.at("name");
    let ok = name.as_str().is_some_and(|name| SKILL_NAME.is_match(name) && !PROTOTYPE_NAMES.contains(&name) && !DEVICE_NAME.is_match(name));
    if !ok {
        refuse!("Bundled skill names must be portable names of up to 64 lowercase letters, numbers and dashes.");
    }
    Ok(json!({
        "name": name,
        "description": words(value.at("description"), 600, "Skill description", false)?,
        "instructions": words(value.at("instructions"), 12000, "Skill instructions", true)?,
    }))
}

fn routine_cadence(value: &Value) -> Result<Value> {
    let weekly = value.text("kind") == Some("weekly");
    fields(value, if weekly { &["kind", "time", "days"] } else { &["kind", "time"] }, "Routine cadence")?;
    let kind = value.at("kind");
    if !kind.as_str().is_some_and(|kind| ["daily", "weekdays", "weekly"].contains(&kind)) {
        refuse!("Bundle routines use daily, weekdays or weekly cadence.");
    }
    let Some(time) = value.text("time").filter(|time| TIME.is_match(time)) else { refuse!("Routine time must use 24-hour HH:MM.") };
    if !weekly {
        return Ok(json!({ "kind": kind, "time": time }));
    }
    let days = value.at("days").as_array().filter(|days| !days.is_empty() && days.len() <= 7);
    let numbers: Option<Vec<i64>> = days.and_then(|days| days.iter().map(|day| whole(day).filter(|day| (0..=6).contains(day))).collect());
    let Some(mut numbers) = numbers.filter(|numbers| numbers.iter().collect::<HashSet<_>>().len() == numbers.len()) else {
        refuse!("A weekly routine needs unique day numbers from 0 (Sunday) to 6 (Saturday).");
    };
    numbers.sort_unstable();
    Ok(json!({ "kind": kind, "time": time, "days": numbers }))
}

fn routine(value: &Value, active: bool) -> Result<Value> {
    fields(value, if active { &["name", "instructions", "cadence", "active"] } else { &["name", "instructions", "cadence"] }, "Bundled routine")?;
    let name = words(value.at("name"), 80, "Routine name", false)?;
    if name.contains(['\\', '/']) || name == "." || name == ".." || PROTOTYPE_NAMES.contains(&name.to_lowercase().as_str()) {
        refuse!("A bundled routine needs a display name without a path or reserved name.");
    }
    let instructions = words(value.at("instructions"), 4000, "Routine instructions", true)?;
    if instructions.starts_with('/') {
        refuse!("Bundled routine instructions cannot start with a slash command.");
    }
    if value.has("active") && !value.at("active").is_boolean() {
        refuse!("A routine's active must be true or false.");
    }
    let mut out = json!({ "name": name, "instructions": instructions, "cadence": routine_cadence(value.at("cadence"))? });
    if value.yes("active") {
        out["active"] = Value::Bool(true);
    }
    Ok(out)
}

fn items(list: &Value, check: impl Fn(&Value) -> Result<Value>, label: &str) -> Result<Value> {
    let Some(list) = list.as_array().filter(|list| !list.is_empty() && list.len() <= MAX_ITEMS) else {
        refuse!("Template bundle {label} must contain between 1 and {MAX_ITEMS} entries.");
    };
    let entries = list.iter().map(check).collect::<Result<Vec<_>>>()?;
    let names: Vec<String> = entries.iter().map(|entry| entry.text("name").unwrap_or_default().nfkc().collect::<String>().to_lowercase()).collect();
    if names.iter().collect::<HashSet<_>>().len() != names.len() {
        refuse!("Template bundle {label} contain a duplicate name.");
    }
    Ok(Value::Array(entries))
}

/// Checks and copies a portable bundle. An absent bundle keeps the original template format.
/// `active` reads a format version 3 bundle, whose routines may say `active`.
pub fn template_bundle(input: Option<&Value>, active: bool) -> Result<Option<Value>> {
    let Some(input) = input else { return Ok(None) };
    fields(input, &["skills", "routines"], "Template bundle")?;
    let mut bundle = Map::new();
    if input.has("skills") {
        bundle.insert("skills".into(), items(input.at("skills"), skill, "skills")?);
    }
    if input.has("routines") {
        bundle.insert("routines".into(), items(input.at("routines"), |value| routine(value, active), "routines")?);
    }
    if bundle.is_empty() {
        refuse!("A template bundle needs skills or routines.");
    }
    if js::stringify(&Value::Object(bundle.clone())).len() > MAX_BYTES {
        refuse!("Template bundle exceeds 64 KiB.");
    }
    Ok(Some(Value::Object(bundle)))
}

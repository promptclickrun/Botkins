//! Marketplace format version 2: the listings a catalog with `"schemaVersion": 2` offers beside its
//! plugins (skills, packs, templates, personalities, standalone hooks), and how a `name@range`
//! is resolved against them. It follows the pure parts of `catalog-v2.mjs`; reading a catalog's
//! files and installing from it are the host's work.

use std::sync::LazyLock;

use bk_base::json::truthy;
use bk_base::{Error, Json, Map, Result, Value, js, json};
use regex::Regex;

use crate::plugin_catalog::agent_category_name;
use crate::template_bundle::REFERENCE;

/// The tools a skill may ask for.
pub const SKILL_TOOLS: [&str; 5] = ["shell", "node", "python", "browser", "network"];
const MAX_LISTINGS: usize = 200;

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,63}$"));
/// `MAJOR.MINOR.PATCH`, with no leading zeros.
pub static SEMVER: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$"));
static SPDX: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9.+-]+(?: (?:AND|OR|WITH) [A-Za-z0-9.+-]+)*$"));
static PREVIEW_FILE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.(?:png|jpe?g|webp)$"));
static RANGE: LazyLock<Regex> = LazyLock::new(|| re(r"^([\^~]?)([0-9]+\.[0-9]+\.[0-9]+)$"));
static CONTROL: LazyLock<Regex> = LazyLock::new(|| re(r"[\p{Cc}\p{Cf}]"));
static HIDDEN: LazyLock<Regex> = LazyLock::new(|| re(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]"));

fn parts(version: &str) -> [f64; 3] {
    let mut out = [f64::NAN; 3];
    for (slot, part) in out.iter_mut().zip(version.split('.')) {
        *slot = js::parse_number(part);
    }
    out
}

/// Negative, zero or positive as `a` is below, equal to or above `b` (both MAJOR.MINOR.PATCH).
pub fn compare_versions(a: &str, b: &str) -> f64 {
    let (x, y) = (parts(a), parts(b));
    for index in 0..3 {
        if x[index] != y[index] {
            return x[index] - y[index];
        }
    }
    0.0
}

/// Whether `version` meets `range`: `^x.y.z`, `~x.y.z` or an exact `x.y.z`, as npm reads them.
pub fn satisfies(version: Option<&str>, range: Option<&str>) -> bool {
    let Some(found) = RANGE.captures(range.unwrap_or_default()) else { return false };
    let (op, base) = (&found[1], &found[2]);
    let Some(version) = version.filter(|version| SEMVER.is_match(version)) else { return false };
    if !SEMVER.is_match(base) {
        return false;
    }
    if op.is_empty() {
        return compare_versions(version, base) == 0.0;
    }
    if compare_versions(version, base) < 0.0 {
        return false;
    }
    let (v, b) = (parts(version), parts(base));
    if op == "~" {
        return v[0] == b[0] && v[1] == b[1];
    }
    if b[0] > 0.0 {
        return v[0] == b[0];
    }
    if b[1] > 0.0 {
        return v[0] == 0.0 && v[1] == b[1];
    }
    compare_versions(version, base) == 0.0
}

/// `name@range` as `(name, range)`.
pub fn reference(text: &Value) -> Option<(String, String)> {
    let found = REFERENCE.captures(text.as_str()?)?;
    Some((found[1].to_owned(), found[2].to_owned()))
}

fn words(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?;
    if js::trim(text).is_empty() || CONTROL.is_match(text) {
        return None;
    }
    Some(js::head(js::trim(text), max).to_owned())
}

fn category(value: &Value) -> Option<String> {
    let word = value.as_str().map(|text| js::trim(text).to_lowercase()).unwrap_or_default();
    if word.is_empty() {
        return None;
    }
    Some(if agent_category_name(&word).is_some() { word } else { "other".to_owned() })
}

fn author_of(author: &Value) -> Option<String> {
    words(if author.is_string() { author } else { author.at("name") }, 80)
}

fn keywords_of(list: &Value) -> Vec<String> {
    list.as_array().map(|list| list.iter().filter_map(|keyword| words(keyword, 40)).take(12).collect()).unwrap_or_default()
}

/// What a text must look like for `RegExp.test(value ?? "")`: a value that is not text is tested as the text it becomes.
fn coerced(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

fn common(raw: &Value) -> Option<Map> {
    if !raw.is_object() || !NAME.is_match(&coerced(raw.at("name"))) || !SEMVER.is_match(&coerced(raw.at("version"))) {
        return None;
    }
    let keywords = keywords_of(raw.at("keywords"));
    let mut out = Map::new();
    out.insert("name".into(), raw.at("name").clone());
    out.insert("version".into(), raw.at("version").clone());
    out.insert("summary".into(), Value::from(words(raw.at("summary"), 240).unwrap_or_default()));
    if let Some(category) = category(raw.at("category")) {
        out.insert("category".into(), Value::from(category));
    }
    if !keywords.is_empty() {
        out.insert("keywords".into(), json!(keywords));
    }
    if let Some(author) = author_of(raw.at("author")) {
        out.insert("author".into(), Value::from(author));
    }
    Some(out)
}

fn refs(list: &Value) -> Vec<Value> {
    list.as_array().map(|list| list.iter().filter(|item| reference(item).is_some()).take(64).cloned().collect()).unwrap_or_default()
}

fn source_is(raw: &Value, expected: &str) -> bool {
    let source = if raw.at("source").is_null() { String::new() } else { js::string(raw.at("source")) };
    source.strip_prefix("./").unwrap_or(&source) == expected
}

fn skill_entry(raw: &Value) -> Option<Value> {
    let mut entry = common(raw)?;
    let name = js::string(raw.at("name"));
    if !source_is(raw, &format!("skills/{name}")) {
        return None;
    }
    let license = raw.text("license").filter(|license| SPDX.is_match(license) && js::len(license) <= 80)?;
    let preview = raw.text("preview").map(|preview| preview.strip_prefix("./").unwrap_or(preview)).unwrap_or_default();
    let tools = |list: &Value| -> Vec<Value> {
        let mut out: Vec<Value> = Vec::new();
        for tool in list.as_array().map(Vec::as_slice).unwrap_or_default() {
            if tool.as_str().is_some_and(|tool| SKILL_TOOLS.contains(&tool)) && !out.contains(tool) {
                out.push(tool.clone());
            }
        }
        out
    };
    let needed = tools(raw.at("requires").at("tools"));
    let optional: Vec<Value> = tools(raw.at("requires").at("optional")).into_iter().filter(|tool| !needed.contains(tool)).collect();
    entry.insert("path".into(), Value::from(format!("skills/{name}")));
    entry.insert("license".into(), Value::from(license));
    if preview.starts_with(&format!("skills/{name}/")) && PREVIEW_FILE.is_match(preview) && !preview.split('/').any(|part| part == ".." || part == ".") {
        entry.insert("preview".into(), Value::from(preview));
    }
    entry.insert("requires".into(), json!({ "tools": needed, "optional": optional }));
    Some(Value::Object(entry))
}

fn pack_entry(raw: &Value) -> Option<Value> {
    let mut entry = common(raw)?;
    let (skills, plugins) = (refs(raw.at("skills")), refs(raw.at("plugins")));
    if skills.is_empty() && plugins.is_empty() {
        return None;
    }
    entry.insert("skills".into(), Value::Array(skills));
    entry.insert("plugins".into(), Value::Array(plugins));
    Some(Value::Object(entry))
}

fn template_entry(raw: &Value) -> Option<Value> {
    let mut entry = common(raw)?;
    let source = format!("templates/{}.json", js::string(raw.at("name")));
    if !source_is(raw, &source) {
        return None;
    }
    entry.insert("source".into(), Value::from(source));
    Some(Value::Object(entry))
}

fn personality_entry(raw: &Value) -> Option<Value> {
    let mut entry = common(raw)?;
    entry.get("author").filter(|author| truthy(author))?;
    if !truthy(&entry["summary"]) || !raw.at("name").is_string() || !raw.at("version").is_string() {
        return None;
    }
    let name = js::string(&entry["name"]);
    let source = raw.text("source")?;
    if source != format!("./personalities/{name}.md") || agent_category_name(&js::string(raw.at("category"))).is_none() {
        return None;
    }
    for (field, limit) in [("displayName", 48), ("summary", 240), ("author", 80), ("example", 280)] {
        let value = raw.text(field)?;
        if js::trim(value).is_empty() || value != js::trim(value) || js::len(value) > limit || HIDDEN.is_match(value) {
            return None;
        }
    }
    entry.insert("displayName".into(), raw.at("displayName").clone());
    entry.insert("example".into(), raw.at("example").clone());
    entry.insert("source".into(), Value::from(js::slice(source, 2, js::len(source))));
    Some(Value::Object(entry))
}

/// A standalone hook listed by a catalog: one JSON file at `hooks/<name>.json`.
fn hook_entry(raw: &Value) -> Option<Value> {
    let mut entry = common(raw)?;
    let source = format!("hooks/{}.json", js::string(raw.at("name")));
    if !source_is(raw, &source) {
        return None;
    }
    entry.insert("source".into(), Value::from(source));
    if let Some(license) = raw.text("license").filter(|license| SPDX.is_match(license)) {
        entry.insert("license".into(), Value::from(license));
    }
    Some(Value::Object(entry))
}

/// A catalog's version 2 listings (`skills`, `packs`, `templates`, `personalities`, `hooks`), or
/// nothing for a catalog that does not set `schemaVersion` 2 or later. An entry that breaks the
/// format is left out, as `agents` does.
pub fn v2_entries(value: &Value) -> Option<Value> {
    let version = value.at("schemaVersion").as_f64().filter(|number| number.is_finite() && number.fract() == 0.0)?;
    if version < 2.0 {
        return None;
    }
    let each = |list: &Value, read: fn(&Value) -> Option<Value>| -> Value {
        let mut seen: Vec<Value> = Vec::new();
        let mut out: Vec<Value> = Vec::new();
        for raw in list.as_array().map(Vec::as_slice).unwrap_or_default() {
            let Some(entry) = read(raw) else { continue };
            if seen.contains(entry.at("name")) {
                continue;
            }
            seen.push(entry.at("name").clone());
            out.push(entry);
            if out.len() >= MAX_LISTINGS {
                break;
            }
        }
        Value::Array(out)
    };
    Some(json!({
        "skills": each(value.at("skills"), skill_entry),
        "packs": each(value.at("packs"), pack_entry),
        "templates": each(value.at("templates"), template_entry),
        "personalities": each(value.at("personalities"), personality_entry),
        "hooks": each(value.at("hooks"), hook_entry),
    }))
}

/// Each `name@range` of `list` resolved in `index` (name to entry with a version), as `(name, range, entry)`.
/// Refuses a missing one or an unmet range.
pub fn resolve_refs(list: &Value, index: &Map, kind: &str, catalog_name: &str) -> Result<Vec<(String, String, Value)>> {
    let mut out = Vec::new();
    for item in list.as_array().map(Vec::as_slice).unwrap_or_default() {
        let Some((name, range)) = reference(item) else { return Err(Error::new(format!("\"{}\" is not a {kind} reference (name@range).", js::string(item)))) };
        let Some(entry) = index.get(&name) else { return Err(Error::new(format!("This needs the {kind} {name} ({range}), which isn't in {catalog_name}."))) };
        if truthy(entry.at("version")) && !satisfies(entry.text("version"), Some(&range)) {
            return Err(Error::new(format!("This needs the {kind} {name} {range}, but {catalog_name} has {}.", js::string(entry.at("version")))));
        }
        out.push((name, range, entry.clone()));
    }
    Ok(out)
}

/// What a template's `requires` or a pack comes to in one catalog: every skill and plugin, each
/// once, with the packs that brought them: `{ skills, plugins, packs }`. `plugins` is the catalog's
/// plugin entries (name to `{ name, version? }`).
pub fn resolve_requires(requires: &Value, v2: &Value, plugins: &Map, catalog_name: &str) -> Result<Value> {
    let index = |key: &str| -> Map { v2.list(key).iter().map(|entry| (js::string(entry.at("name")), entry.clone())).collect() };
    let (skill_index, pack_index) = (index("skills"), index("packs"));
    let mut skills: Vec<(String, Value)> = Vec::new();
    let mut plugin_names: Vec<String> = Vec::new();
    let add_skills = |skills: &mut Vec<(String, Value)>, items: Vec<(String, String, Value)>| {
        for (name, _, entry) in items {
            if !skills.iter().any(|(kept, _)| *kept == name) {
                skills.push((name, entry));
            }
        }
    };
    let add_plugins = |names: &mut Vec<String>, items: Vec<(String, String, Value)>| {
        for (name, ..) in items {
            if !names.contains(&name) {
                names.push(name);
            }
        }
    };
    add_skills(&mut skills, resolve_refs(requires.at("skills"), &skill_index, "skill", catalog_name)?);
    add_plugins(&mut plugin_names, resolve_refs(requires.at("plugins"), plugins, "plugin", catalog_name)?);
    let packs: Vec<Value> = resolve_refs(requires.at("packs"), &pack_index, "pack", catalog_name)?.into_iter().map(|(.., entry)| entry).collect();
    for pack in &packs {
        add_skills(&mut skills, resolve_refs(pack.at("skills"), &skill_index, "skill", catalog_name)?);
        add_plugins(&mut plugin_names, resolve_refs(pack.at("plugins"), plugins, "plugin", catalog_name)?);
    }
    Ok(json!({ "skills": skills.into_iter().map(|(_, entry)| entry).collect::<Vec<_>>(), "plugins": plugin_names, "packs": packs }))
}

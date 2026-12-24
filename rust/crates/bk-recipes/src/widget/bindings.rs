//! A tree is content, never a program (`widget-bindings.mjs`). Only these leaf properties read
//! values. In particular, a refresh cannot supply actions, artwork markup, styles or node types.

use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js};
use regex::Regex;
use serde_json::json;

use crate::widget::{choose_text, fail, number, object};

const CONTAINER: &[&str] = &["children", "spacing"];
const METER: &[&str] = &["value", "max", "track", "thickness", "fill"];
const COMMON: &[&str] =
    &["type", "frame", "padding", "alignment", "background", "foreground", "cornerRadius", "opacity", "offset", "accent", "repeat", "show", "hide"];
const DYNAMIC: &[&str] = &["text", "name", "label", "value", "max", "values"];

/// The node types, in the order the messages list them, and the properties each one has beyond the
/// common ones.
const TYPES: &[(&str, &[&str])] = &[
    ("VStack", CONTAINER),
    ("HStack", CONTAINER),
    ("ZStack", CONTAINER),
    ("Grid", &["children", "spacing", "columns"]),
    ("Spacer", &[]),
    ("Text", &["text", "font", "lineLimit", "minimumScale"]),
    ("Icon", &["name", "symbol", "weight"]),
    ("Shape", &["shape", "fill", "d", "stroke", "strokeWidth"]),
    ("Gauge", METER),
    ("Ring", METER),
    ("Bar", METER),
    ("Chart", &["style", "values", "thickness", "fill"]),
    ("Divider", &["thickness"]),
    ("Image", &["src", "label"]),
    ("Link", &["target", "label", "children"]),
    ("Button", &["intent", "label", "children"]),
];

static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{([^{}]*)\}\}").expect("a fixed pattern"));
static EXACT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\{\{([^{}]*)\}\}$").expect("a fixed pattern"));
static BRACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{|\}\}").expect("a fixed pattern"));

const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// A part of a binding or a key of a tree's data: a name or an index, and never one that reaches a
/// prototype.
pub(crate) fn valid_key(key: &str) -> bool {
    let name = key.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    let index = !key.is_empty() && key.chars().all(|c| c.is_ascii_digit());
    (name || index) && !matches!(key, "constructor" | "prototype" | "__proto__")
}

fn check_json(value: &Value, path: &str, depth: usize, data: bool) -> Result<()> {
    if depth > if data { 8 } else { 26 } {
        return fail(path, if data { "limit data to eight levels" } else { "reduce the layout depth" });
    }
    match value {
        Value::Array(items) => {
            if data && items.len() > 40 {
                return fail(path, "use at most 40 entries");
            }
            for (i, item) in items.iter().enumerate() {
                check_json(item, &format!("{path}[{i}]"), depth + 1, data)?;
            }
        }
        Value::Object(map) => {
            for (key, item) in crate::util::entries(map) {
                if !valid_key(key) || js::len(key) > 60 {
                    return fail(path, "use short keys made of letters, digits and underscores");
                }
                check_json(item, &format!("{path}.{key}"), depth + 1, data)?;
            }
        }
        Value::Number(_) => {
            number(Some(value), path, -MAX_SAFE, MAX_SAFE, false)?;
        }
        Value::String(text) => {
            static HIDDEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\x{FFFE}\x{FFFF}]").expect("a fixed pattern"));
            if HIDDEN.is_match(text) {
                return fail(path, "use plain visible text");
            }
        }
        Value::Null | Value::Bool(_) => {}
    }
    Ok(())
}

/// The layout and data a bot sent, before anything is bound: plain objects, bounded, without
/// private values.
pub fn check_widget_input(layout: &Value, data: &Value, families: &[&str], scrub: &dyn Fn(&str) -> String) -> Result<()> {
    let layout_map = object(Some(layout), "layout", Some(families))?;
    for family in ["small", "medium", "large"] {
        if !layout_map.truthy(family) {
            return fail(&format!("layout.{family}"), "supply a complete tree");
        }
    }
    object(Some(data), "data", None)?;
    for (name, value, limit) in [("layout", layout, 48usize), ("data", data, 16)] {
        let json = js::stringify(value);
        if json.len() > limit * 1024 {
            return fail(name, &format!("keep it under {limit} KiB"));
        }
        if scrub(&json) != json {
            return fail(name, "remove private values");
        }
        check_json(value, name, 1, name == "data")?;
    }
    Ok(())
}

/// What a binding reads: a value of the scope, found one part at a time.
fn read(key: &str, scope: &Value, at: &str) -> Result<Value> {
    let mut found = scope.clone();
    for part in key.split('.') {
        let next = match &found {
            Value::Object(map) if valid_key(part) => map.get(part).cloned(),
            Value::Array(items) if valid_key(part) => {
                if part == "length" {
                    Some(Value::from(items.len()))
                } else if part.bytes().all(|b| b.is_ascii_digit()) {
                    part.parse::<usize>().ok().and_then(|i| items.get(i)).cloned()
                } else {
                    None
                }
            }
            _ => None,
        };
        let Some(next) = next else { return fail(at, &format!("unresolved binding {{{{{key}}}}}")) };
        found = next;
    }
    if found.is_null() {
        return fail(at, &format!("missing value for {{{{{key}}}}}"));
    }
    Ok(found)
}

fn resolve(value: &Value, scope: &Value, at: &str, interpolate: bool) -> Result<Value> {
    let Value::String(text) = value else { return Ok(value.clone()) };
    if !interpolate && let Some(exact) = EXACT.captures(text) {
        return read(&exact[1], scope, at);
    }
    if BRACES.is_match(&TOKEN.replace_all(text, "")) {
        return fail(at, "use {{key}} or {{item.key}} for a binding");
    }
    let mut used = 0;
    let mut out = String::new();
    let mut last = 0;
    for token in TOKEN.captures_iter(text) {
        let whole = token.get(0).expect("a match has a whole");
        out.push_str(&text[last..whole.start()]);
        last = whole.end();
        let key = &token[1];
        let found = read(key, scope, at)?;
        if matches!(found, Value::Object(_) | Value::Array(_)) {
            return fail(at, &format!("{{{{{key}}}}} needs a single value"));
        }
        let shown = js::string(&found);
        used += js::len(&shown);
        if used > 320 {
            return fail(at, "shorten the bound text to 320 characters");
        }
        out.push_str(&shown);
    }
    out.push_str(&text[last..]);
    Ok(Value::String(out))
}

fn properties(kind: &str) -> &'static [&'static str] {
    TYPES.iter().find(|(name, _)| *name == kind).map_or(&[], |(_, fields)| fields)
}

/// Checks what a node holds before any binding: its type, its properties and its place.
pub type StaticCheck<'a> = dyn Fn(&Map, &str) -> Result<()> + 'a;

/// Bound both the authored tree (including hidden branches) and each expansion. Repeats share a
/// work budget even when their contents are hidden or empty.
pub fn bind_tree(root: &Value, data: &Value, family: &str, check_static: &StaticCheck) -> Result<Value> {
    let mut count = 0;
    check(root, family, 1, &mut count, check_static)?;
    let mut work = 0;
    let mut nodes = expand(root, family, data, &mut work)?;
    Ok(if nodes.is_empty() { Value::Null } else { nodes.swap_remove(0) })
}

fn check(node: &Value, path: &str, depth: usize, count: &mut usize, check_static: &StaticCheck) -> Result<()> {
    if depth > 10 {
        return fail(path, "maximum depth is 10");
    }
    *count += 1;
    if *count > 96 {
        return fail(path, "maximum 96 nodes per size");
    }
    let map = object(Some(node), path, None)?;
    let names: Vec<&str> = TYPES.iter().map(|(name, _)| *name).collect();
    let kind = choose_text(map.get("type"), &format!("{path}.type"), &names)?;
    let own = properties(kind);
    let kids = own.contains(&"children");
    let allowed: Vec<&str> = COMMON.iter().chain(own).copied().chain((!kids).then_some("rotation")).collect();
    object(Some(node), path, Some(&allowed))?;
    if depth == 1 && (map.contains_key("repeat") || map.contains_key("hide") || map.contains_key("show")) {
        return fail(path, "the root must always be present");
    }
    if map.contains_key("hide") && map.contains_key("show") {
        return fail(path, "use show or hide, not both");
    }
    check_static(map, path)?;
    if kids {
        let Some(children) = map.get("children").and_then(Value::as_array).filter(|c| !c.is_empty()) else { return fail(path, "supply at least one child") };
        for (i, child) in children.iter().enumerate() {
            check(child, &format!("{path}.children[{i}]"), depth + 1, count, check_static)?;
        }
    }
    Ok(())
}

fn expand(raw: &Value, path: &str, scope: &Value, work: &mut usize) -> Result<Vec<Value>> {
    *work += 1;
    if *work > 256 {
        return fail(path, "reduce repeats to at most 256 expanded nodes per size");
    }
    let map = raw.as_object().ok_or_else(|| Error::new("A node is an object."))?;
    if let Some(repeat) = map.get("repeat") {
        let entries = resolve(repeat, scope, &format!("{path}.repeat"), false)?;
        let Some(entries) = entries.as_array().filter(|e| e.len() <= 40) else { return fail(path, "repeat needs a binding to an array of up to 40 values") };
        let mut child = map.clone();
        child.shift_remove("repeat");
        let child = Value::Object(child);
        let mut out = Vec::new();
        for (index, item) in entries.iter().enumerate() {
            let mut inner = scope.as_object().cloned().unwrap_or_default();
            inner.insert("item".into(), item.clone());
            inner.insert("index".into(), json!(index));
            out.extend(expand(&child, &format!("{path}.repeat[{index}]"), &Value::Object(inner), work)?);
        }
        return Ok(out);
    }
    let mut hidden = false;
    for key in ["show", "hide"] {
        if let Some(condition) = map.get(key) {
            let at = format!("{path}.{key}");
            let on = resolve(condition, scope, &at, false)?;
            let Some(on) = on.as_bool() else { return fail(&at, "use a boolean binding") };
            if on == (key == "hide") {
                hidden = true;
            }
        }
    }
    let mut node = map.clone();
    node.insert("path".into(), Value::String(path.to_owned()));
    for key in DYNAMIC {
        if let Some(value) = map.get(*key) {
            node.insert((*key).into(), resolve(value, scope, &format!("{path}.{key}"), *key == "label" || *key == "text")?);
        }
    }
    if let Some(children) = map.get("children").filter(|c| bk_base::json::truthy(c)) {
        let mut bound = Vec::new();
        for (i, child) in children.as_array().map_or(&[][..], Vec::as_slice).iter().enumerate() {
            bound.extend(expand(child, &format!("{path}.children[{i}]"), scope, work)?);
        }
        node.insert("children".into(), Value::Array(bound));
    }
    Ok(if hidden { Vec::new() } else { vec![Value::Object(node)] })
}

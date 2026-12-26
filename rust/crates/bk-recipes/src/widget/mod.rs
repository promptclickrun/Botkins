//! Home Screen widgets: a tree a bot designs, checked, drawn, rendered to PNG for its review, and
//! saved so a routine can refresh it (`widget-*.mjs`, `home-widgets.mjs`).
//!
//! A tree is content, never a program. Nothing in it runs code or loads a URL.

pub mod art;
pub mod bindings;
pub mod drawing;
pub mod geometry;
pub mod home;
pub mod icons;
pub mod manage;
pub mod marks;
pub mod proof;
pub mod raster;
pub mod refresh;
pub mod render;
pub mod review;
pub mod rows;
pub mod tree;
pub mod typeset;

use bk_base::{Error, Map, Result, Value, js, json};

use crate::util::entries;

/// `Widget <path>: <message>.`, the sentence every refusal of a tree starts with.
pub(crate) fn fail<T>(path: &str, message: &str) -> Result<T> {
    Err(Error::new(format!("Widget {path}: {message}.")))
}

/// A field that is there and not `null` (`??`).
pub(crate) fn given<'a>(map: &'a Map, key: &str) -> Option<&'a Value> {
    map.get(key).filter(|value| !value.is_null())
}

/// `Math.round(n * 100) / 100`.
pub(crate) fn round2(n: f64) -> f64 {
    js::round(n * 100.0) / 100.0
}

/// A number as JSON writes it.
pub(crate) fn num(n: f64) -> Value {
    json::number(n)
}

/// A plain object, with only the allowed keys when they are given.
pub(crate) fn object<'a>(value: Option<&'a Value>, path: &str, allowed: Option<&[&str]>) -> Result<&'a Map> {
    let Some(map) = value.and_then(Value::as_object) else { return fail(path, "expected a plain object") };
    if let Some(allowed) = allowed
        && let Some((extra, _)) = entries(map).into_iter().find(|(key, _)| !allowed.contains(&key.as_str()))
    {
        return fail(&format!("{path}.{extra}"), &format!("unknown property; use {}", allowed.join(", ")));
    }
    Ok(map)
}

/// A finite number in a range, a whole one when asked.
pub(crate) fn number(value: Option<&Value>, path: &str, min: f64, max: f64, integer: bool) -> Result<f64> {
    match value.and_then(Value::as_f64) {
        Some(n) if n.is_finite() && n >= min && n <= max && (!integer || n.fract() == 0.0) => Ok(n),
        _ => fail(path, &format!("expected {} from {} to {}", if integer { "an integer" } else { "a number" }, js::number(min), js::number(max))),
    }
}

/// One of the listed values.
pub(crate) fn choose<'a>(value: Option<&'a Value>, path: &str, choices: &[Value]) -> Result<&'a Value> {
    match value {
        Some(found) if choices.iter().any(|choice| same_value(choice, found)) => Ok(found),
        _ => fail(path, &format!("choose {}", choices.iter().map(js::string).collect::<Vec<_>>().join(", "))),
    }
}

/// One of the listed texts.
pub(crate) fn choose_text<'a>(value: Option<&'a Value>, path: &str, choices: &[&str]) -> Result<&'a str> {
    match value.and_then(Value::as_str) {
        Some(found) if choices.contains(&found) => Ok(found),
        _ => fail(path, &format!("choose {}", choices.join(", "))),
    }
}

/// `true` or `false` and nothing else.
pub(crate) fn choose_flag(value: Option<&Value>, path: &str) -> Result<bool> {
    match value.and_then(Value::as_bool) {
        Some(flag) => Ok(flag),
        None => fail(path, "choose true, false"),
    }
}

fn same_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        _ => a == b,
    }
}

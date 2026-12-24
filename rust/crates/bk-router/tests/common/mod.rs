//! What the golden tests share: the steps the JavaScript played (`tests/golden/*.json`, made by
//! `node tests/generate.mjs`), replayed here, and the comparison of what it said with what this says.

#![allow(dead_code)]

use std::path::Path;

pub mod flow;
pub mod host;

use bk_base::{Json, Value};

/// How an answer looks: nothing (JavaScript's `undefined`), a value, or a refusal in words.
pub type Answer = Result<Option<Value>, String>;

/// A step of the golden file.
pub struct Step<'a> {
    pub call: &'a str,
    pub args: &'a [Value],
    pub id: Option<&'a str>,
    pub raw: &'a Value,
}

/// Plays the steps of `group` through `run`, and says which step differs and how.
pub fn replay(group: &str, mut run: impl FnMut(&Step) -> Answer) -> usize {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{group}.json"));
    let text = std::fs::read_to_string(&file).unwrap_or_else(|error| panic!("{}: {error}", file.display()));
    let steps: Vec<Value> = serde_json::from_str(&text).expect("a golden file is JSON");
    let mut failures = Vec::new();
    for (at, raw) in steps.iter().enumerate() {
        let step = Step { call: raw.text("call").unwrap_or_default(), args: raw.list("args"), id: raw.text("id"), raw };
        let answer = run(&step);
        let wanted: Answer = match raw.text("throws") {
            Some(words) => Err(words.to_owned()),
            None => Ok(raw.get("out").cloned()),
        };
        let fine = match (&answer, &wanted) {
            (Ok(got), Ok(want)) => match (got, want) {
                (None, None) => true,
                (Some(got), Some(want)) => same(got, want),
                _ => false,
            },
            (Err(got), Err(want)) => got == want,
            _ => false,
        };
        if !fine {
            failures.push(format!(
                "step {at}: {} {}\n   JavaScript: {}\n   Rust:       {}",
                step.call,
                show(&Value::Array(step.args.to_vec())),
                describe(&wanted),
                describe(&answer)
            ));
        }
    }
    assert!(failures.is_empty(), "{} of {} steps differ:\n{}", failures.len(), steps.len(), failures.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
    steps.len()
}

fn describe(answer: &Answer) -> String {
    match answer {
        Ok(None) => "(nothing)".into(),
        Ok(Some(value)) => show(value),
        Err(words) => format!("refused: {words}"),
    }
}

fn show(value: &Value) -> String {
    let text = bk_base::js::stringify(value);
    if text.len() > 600 { format!("{}...", bk_base::js::head(&text, 600)) } else { text }
}

/// Equal as the app sees them: numbers by their value, objects with their fields in the same order.
pub fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|((kx, vx), (ky, vy))| kx == ky && same(vx, vy)),
        _ => a == b,
    }
}

/// Whether the argument is JavaScript's `undefined`.
pub fn undefined(value: &Value) -> bool {
    value.get("$undefined").is_some()
}

/// `String(value ?? "")`.
pub fn text(value: &Value) -> String {
    if value.is_null() || undefined(value) { String::new() } else { bk_base::js::string(value) }
}

/// The argument as the JavaScript made it: `{ "$undefined": 1 }` is nothing (null here), `{ "$repeat": [text, times] }`
/// a long text, and `{ "$base": level, set?, del? }` a shipped policy table with fields set or removed.
pub fn value(arg: &Value) -> Value {
    value_with(arg, &Value::Null)
}

/// [`value`], with `{ "$world": { ... } }` made the world a step kept, with those fields on top.
pub fn value_with(arg: &Value, world: &Value) -> Value {
    let value = |arg: &Value| value_with(arg, world);
    match arg {
        Value::Object(fields) if fields.contains_key("$world") => {
            let mut out = world.as_object().cloned().unwrap_or_default();
            if let Value::Object(on_top) = value(&fields["$world"]) {
                out.extend(on_top);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(value).collect()),
        Value::Object(fields) if fields.contains_key("$undefined") => Value::Null,
        Value::Object(fields) if fields.contains_key("$repeat") => {
            let [text, times] = fields["$repeat"].as_array().map(Vec::as_slice).unwrap_or_default() else { return Value::Null };
            Value::String(text.as_str().unwrap_or_default().repeat(times.as_u64().unwrap_or(0) as usize))
        }
        Value::Object(fields) if fields.contains_key("$base") => based(fields),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, field)| (key.clone(), value(field))).collect()),
        other => other.clone(),
    }
}

fn based(fields: &bk_base::Map) -> Value {
    let mut table = bk_router::policy::levels().at(fields["$base"].as_str().unwrap_or_default()).clone();
    let steps = |fields: &bk_base::Map, key: &str| -> Vec<(String, Value)> {
        match fields.get(key) {
            Some(Value::Object(set)) => set.iter().map(|(path, value)| (path.clone(), value.clone())).collect(),
            Some(Value::Array(del)) => del.iter().filter_map(|path| path.as_str().map(|path| (path.to_owned(), Value::Null))).collect(),
            _ => Vec::new(),
        }
    };
    for (path, new) in steps(fields, "set") {
        change(&mut table, &path, Some(new));
    }
    for (path, _) in steps(fields, "del") {
        change(&mut table, &path, None);
    }
    table
}

/// Sets (or removes, for none) the field at a dotted path; array items are named by their place.
fn change(table: &mut Value, path: &str, new: Option<Value>) {
    let mut parts: Vec<&str> = path.split('.').collect();
    let Some(last) = parts.pop() else { return };
    let mut node = table;
    for key in parts {
        let next = match node {
            Value::Array(items) => key.parse::<usize>().ok().and_then(|at| items.get_mut(at)),
            other => other.get_mut(key),
        };
        let Some(next) = next else { return };
        node = next;
    }
    match (node, new) {
        (Value::Object(fields), Some(new)) => {
            fields.insert(last.to_owned(), new);
        }
        (Value::Object(fields), None) => {
            fields.shift_remove(last);
        }
        (Value::Array(items), Some(new)) => {
            if let Some(slot) = last.parse::<usize>().ok().and_then(|at| items.get_mut(at)) {
                *slot = new;
            }
        }
        _ => {}
    }
}

/// A text longer than 80 units, as `len|first 30|last 30`: a long text is checked by its size and its two ends.
pub fn brief(value: &Value) -> Value {
    match value {
        Value::String(text) if bk_base::js::len(text) > 80 => {
            Value::String(format!("{}|{}|{}", bk_base::js::len(text), bk_base::js::head(text, 30), bk_base::js::tail(text, 30)))
        }
        Value::Array(items) => Value::Array(items.iter().map(brief).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, field)| (key.clone(), brief(field))).collect()),
        other => other.clone(),
    }
}

//! Replays what the JavaScript host answered (`tests/golden/*.json`, made by `tests/generate.mjs`) and
//! checks the Rust host gives the same: the same value with its keys in the same order, or the same
//! refusal in the same words.

mod adapters;

use std::path::PathBuf;

use adapters::{Args, Out, dispatch};
use bk_a2ui::format::with_time_zone;
use bk_base::{js, time::with_now};
use serde_json::Value;

/// The moment the generator holds the JavaScript clock at (2026-01-15T12:30:45.123Z).
const FIXED_NOW: i64 = 1_768_480_245_123;

fn read(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

thread_local! {
    static DICT: Vec<Value> = read("dict").as_array().cloned().unwrap_or_default();
}

/// Long strings that repeat are kept once in `dict.json`; puts each back where a file names it.
fn expand(value: Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(expand).collect()),
        Value::Object(map) => match map.get("$s").and_then(Value::as_u64).filter(|_| map.len() == 1) {
            Some(at) => DICT.with(|dict| dict[at as usize].clone()),
            None => Value::Object(map.into_iter().map(|(key, value)| (key, expand(value))).collect()),
        },
        other => other,
    }
}

fn golden(name: &str) -> Value {
    expand(read(name))
}

/// A whole number is a whole number whichever way it was written, and an object keeps its key order.
fn canonical(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0 && number.as_i64().is_none() => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, value)| (key.clone(), canonical(value))).collect()),
        other => other.clone(),
    }
}

/// 64-bit FNV-1a, as `lib.mjs` computes it.
fn fnv(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Whether `actual` is what `expected` records: the value, or the hash and length of a long one.
fn same(expected: &Value, actual: &Value) -> bool {
    let shown = js::stringify(&canonical(actual));
    match expected.as_object().filter(|map| map.len() == 2 && map.contains_key("$h")) {
        Some(map) => map["$h"].as_str() == Some(&fnv(&shown)) && map["$n"].as_u64() == Some(js::len(&shown) as u64),
        None => js::stringify(&canonical(expected)) == shown,
    }
}

fn expected_problem(expected: &Value, out: &Out) -> Option<String> {
    if expected.get("throws").is_some() {
        return None;
    }
    if let Some(error) = expected.get("err") {
        let Err(actual) = out else { return Some(format!("expected the refusal {error}, got {out:?}")) };
        if !same(error, &Value::String(actual.message().to_owned())) {
            return Some(format!("expected the refusal {error}\n   got {:?}", actual.message()));
        }
        return match expected.get("problems") {
            Some(problems) if !(actual.is_validation() && same(problems, &Value::from(actual.problems()))) => {
                Some(format!("expected the problems {problems}\n   got {:?}", actual.problems()))
            }
            None if actual.is_validation() && actual.problems().len() != 1 => Some(format!("expected a single refusal, got problems {:?}", actual.problems())),
            _ => None,
        };
    }
    match (expected.get("ok"), out) {
        (Some(value), Ok(Some(actual))) if same(value, actual) => None,
        (Some(value), Ok(Some(actual))) => Some(format!("expected {value}\n   got {}", js::stringify(&canonical(actual)))),
        (None, Ok(None)) if expected.get("undef").is_some() => None,
        _ => Some(format!("expected {expected}, got {out:?}")),
    }
}

fn arguments(raw: &Value) -> Args {
    Args(
        raw.as_array()
            .map(|list| {
                list.iter()
                    .map(|arg| (!(arg.as_object().is_some_and(|map| map.len() == 1 && map.contains_key("$undef")))).then(|| arg.clone()))
                    .map(|arg| arg.map(|arg| deref(&arg)))
                    .collect()
            })
            .unwrap_or_default(),
    )
}

thread_local! {
    static CORPUS: Value = golden("corpus");
}

/// The repository's top folder, where fixtures a case names are read from.
fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

/// Puts a shared input of the corpus, a long string or a fixture file where a case names it.
fn deref(value: &Value) -> Value {
    if let Some(parts) = value.as_object().filter(|map| map.len() == 1).and_then(|map| map.get("$rep")).and_then(Value::as_array) {
        let text = |at: usize| parts[at].as_str().unwrap_or("");
        return Value::String(format!("{}{}", text(0), text(1).repeat(parts[2].as_u64().unwrap_or(0) as usize)));
    }
    if let Some(path) = value.as_object().and_then(|map| map.get("$file")).and_then(Value::as_str) {
        let full = repo().join(path);
        let text = std::fs::read_to_string(&full).unwrap_or_else(|error| panic!("{}: {error}", full.display()));
        let mut found: Value = serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", full.display()));
        for key in value["$get"].as_array().into_iter().flatten() {
            found = match key.as_u64() {
                Some(at) => found[at as usize].clone(),
                None => found[key.as_str().unwrap_or("")].clone(),
            };
        }
        return found;
    }
    if let Some(parts) = value.as_object().filter(|map| map.len() == 1).and_then(|map| map.get("$mut")).and_then(Value::as_array) {
        let name = parts[0].as_str().and_then(|name| name.strip_prefix("corpus:")).unwrap_or("");
        let mut base = CORPUS.with(|corpus| corpus[name].clone());
        let path = parts[1].as_array().cloned().unwrap_or_default();
        let (last, path) = path.split_last().expect("a place to change");
        let mut at = &mut base;
        for key in path {
            at = match key.as_u64() {
                Some(index) => &mut at[index as usize],
                None => &mut at[key.as_str().unwrap_or("")],
            };
        }
        let dropped = parts[2].as_object().is_some_and(|map| map.len() == 1 && map.contains_key("$drop"));
        match (at, last.as_u64()) {
            (Value::Array(items), Some(index)) if dropped => {
                items.remove(index as usize);
            }
            (Value::Array(items), Some(index)) => items[index as usize] = deref(&parts[2]),
            (Value::Object(map), _) if dropped => {
                map.shift_remove(last.as_str().unwrap_or(""));
            }
            (at, _) => at[last.as_str().unwrap_or("")] = deref(&parts[2]),
        }
        return base;
    }
    match value {
        Value::Array(items) => Value::Array(items.iter().map(deref).collect()),
        Value::Object(map) => match map.get("$ref").and_then(Value::as_str).filter(|_| map.len() == 1).and_then(|name| name.strip_prefix("corpus:")) {
            Some(name) => CORPUS.with(|corpus| corpus[name].clone()),
            None => Value::Object(map.iter().map(|(key, value)| (key.clone(), deref(value))).collect()),
        },
        other => other.clone(),
    }
}

fn check(group: &str) {
    let cases = golden(group);
    let cases = cases.as_array().expect("a list of cases");
    let mut failed = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let f = case["f"].as_str().unwrap_or("");
        let args = arguments(&case["a"]);
        let out = with_now(FIXED_NOW, || with_time_zone("America/New_York", || dispatch(f, &args)));
        let Some(out) = out else {
            failed.push(format!("#{index} {f}: no adapter"));
            continue;
        };
        if let (Ok(dir), Ok(Some(actual))) = (std::env::var("GOLDEN_DUMP"), &out) {
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(PathBuf::from(&dir).join(format!("{group}-{index}.rs.json")), js::stringify(&canonical(actual)));
        }
        if let Some(problem) = expected_problem(&case["o"], &out) {
            let input: String = case["a"].to_string().chars().take(300).collect();
            failed.push(format!("#{index} {f}({input})\n   {problem}"));
        }
    }
    assert!(
        failed.is_empty(),
        "{group}: {} of {} cases differ from the JavaScript:\n{}",
        failed.len(),
        cases.len(),
        failed.iter().take(12).cloned().collect::<Vec<_>>().join("\n")
    );
}

#[test]
fn avatar() {
    check("avatar");
}

#[test]
fn prompt() {
    check("prompt");
}

#[test]
fn url() {
    check("url");
}

#[test]
fn data() {
    check("data");
}

#[test]
fn dynamic() {
    check("dynamic");
}

#[test]
fn labels() {
    check("labels");
}

#[test]
fn misc() {
    check("misc");
}

#[test]
fn catalog() {
    check("catalog");
}

#[test]
fn messages() {
    check("messages");
}

#[test]
fn surfaces() {
    check("surfaces");
}

#[test]
fn spec() {
    check("spec");
}

#[test]
fn components() {
    check("components");
}

#[test]
fn envelope() {
    check("envelope");
}

#[test]
fn decisions() {
    check("decisions");
}

#[test]
fn exec() {
    check("exec");
}

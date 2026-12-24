//! What the golden tests share: the cases the JavaScript answered, and how they are replayed.
#![allow(dead_code)]

use bk_base::{Json, Value};

/// One case the JavaScript answered.
pub struct Case {
    pub f: String,
    pub a: Vec<Value>,
    pub r: Option<Value>,
    pub err: Option<String>,
}

pub fn cases(name: &str) -> Vec<Case> {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let golden: Value = serde_json::from_str(&text).expect("golden is JSON");
    let shared = golden.list("shared");
    golden
        .list("cases")
        .iter()
        .map(|case| Case {
            f: case.text("f").unwrap_or_default().to_owned(),
            a: case.list("a").iter().map(|item| unfolded(item, shared)).collect(),
            r: case.get("r").map(|item| unfolded(item, shared)),
            err: case.text("err").map(str::to_owned),
        })
        .collect()
}

/// Puts back what the script wrote once: `{"$ref": n}` is the n-th of the golden's `shared` values.
pub fn unfolded(value: &Value, shared: &[Value]) -> Value {
    match value {
        Value::Object(map) => match map.get("$ref").and_then(Value::as_u64) {
            Some(at) => unfolded(&shared[at as usize], shared),
            None => Value::Object(map.iter().map(|(key, item)| (key.clone(), unfolded(item, shared))).collect()),
        },
        Value::Array(items) => Value::Array(items.iter().map(|item| unfolded(item, shared)).collect()),
        other => other.clone(),
    }
}

fn show(value: &Result<Value, String>) -> String {
    match value {
        Ok(value) => serde_json::to_string(value).unwrap_or_default(),
        Err(message) => format!("error {message:?}"),
    }
}

/// Replays every case with `run`, which gives what the Rust code answers (or its error), and fails with the first mismatches.
pub fn replay(name: &str, mut run: impl FnMut(&Case) -> Option<Result<Value, String>>) -> usize {
    let mut bad = Vec::new();
    let mut count = 0;
    for case in cases(name) {
        let Some(got) = run(&case) else {
            bad.push(format!("{}: no such function", case.f));
            continue;
        };
        count += 1;
        let want = match (&case.err, &case.r) {
            (Some(err), _) => Err(err.clone()),
            (None, Some(r)) => Ok(r.clone()),
            (None, None) => Ok(Value::Null),
        };
        if !same(&got, &want) {
            let given: String = serde_json::to_string(&case.a).unwrap_or_default().chars().take(400).collect();
            bad.push(format!("{} {given}\n   want {}\n   got  {}", case.f, show(&want), show(&got)));
        }
    }
    assert!(bad.is_empty(), "{} of {} cases differ:\n{}", bad.len(), count, bad.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
    count
}

/// JSON equal as JavaScript writes it: a whole number is the same however it was read.
pub fn same(a: &Result<Value, String>, b: &Result<Value, String>) -> bool {
    match (a, b) {
        (Ok(a), Ok(b)) => serde_json::to_string(a).ok() == serde_json::to_string(b).ok() || equal(a, b),
        _ => a == b,
    }
}

fn equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| equal(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|((kx, x), (ky, y))| kx == ky && equal(x, y)),
        _ => a == b,
    }
}

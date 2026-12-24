//! Reads the golden vectors the JavaScript generator wrote, and compares what Rust answers with them.

#![allow(dead_code)]

use std::{fs::File, io::Read, path::Path};

use bk_base::Value;
use bk_relay::taken::{OF_A_RUN, OF_A_STEP};

pub mod relay;
use flate2::read::GzDecoder;

/// The cases of one golden file.
pub fn load(name: &str) -> Vec<Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json.gz"));
    let mut text = String::new();
    GzDecoder::new(File::open(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).read_to_string(&mut text).expect("a gzip text");
    let value: Value = serde_json::from_str(&text).expect("JSON");
    match value {
        Value::Array(cases) => cases,
        other => vec![other],
    }
}

/// The same as the host gives it: of a turn and of a step only what is read of them.
pub fn taken(value: &Value) -> Value {
    let only = |one: &Value, keys: &[&str]| match one {
        Value::Object(map) => map.iter().filter(|(key, _)| keys.contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect(),
        other => other.clone(),
    };
    let run = |run: &Value| {
        let mut shown: Value = only(run, &OF_A_RUN);
        if let Some(steps) = run.get("steps").and_then(Value::as_array) {
            shown["steps"] = steps.iter().map(|step| only(step, &OF_A_STEP)).collect();
        }
        shown
    };
    match value {
        Value::Object(map) => map
            .iter()
            .map(|(key, value)| {
                let value = match (key.as_str(), value) {
                    ("run", value) => run(value),
                    ("runs", Value::Array(runs)) => runs.iter().map(run).collect(),
                    _ => value.clone(),
                };
                (key.clone(), value)
            })
            .collect(),
        other => other.clone(),
    }
}

/// What a function answered: a value, or the sentence it refused with.
pub type Answer = Result<Value, String>;

/// Checks one case: `fn` and `args` went in, `out` or `err` is what the JavaScript answered.
pub fn check(case: &Value, what: &str, got: Answer) {
    let expected: Answer = match (case.get("out"), case.get("err")) {
        (Some(out), _) => Ok(out.clone()),
        (_, Some(err)) => Err(err.as_str().unwrap_or_default().to_owned()),
        _ => panic!("a case without an answer"),
    };
    let same = match (&expected, &got) {
        (Ok(a), Ok(b)) => same_json(a, b),
        _ => expected == got,
    };
    assert!(same, "{what}\n  args: {}\n  JavaScript: {expected:?}\n  Rust:       {got:?}", case.get("args").map_or_else(String::new, ToString::to_string));
}

/// Equal as JavaScript sees them: 5 and 5.0 are the same number.
pub fn same_json(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same_json(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().zip(y.iter()).all(|((kx, vx), (ky, vy))| kx == ky && same_json(vx, vy)),
        _ => a == b,
    }
}

/// Where two values first differ, as a path and the two sides there, so a long answer can be read.
pub fn first_difference(a: &Value, b: &Value) -> String {
    fn walk(a: &Value, b: &Value, path: &str) -> Option<String> {
        match (a, b) {
            (Value::Array(x), Value::Array(y)) => {
                for (index, (x, y)) in x.iter().zip(y).enumerate() {
                    if let Some(found) = walk(x, y, &format!("{path}[{index}]")) {
                        return Some(found);
                    }
                }
                (x.len() != y.len()).then(|| format!("{path}: {} items against {}", x.len(), y.len()))
            }
            (Value::Object(x), Value::Object(y)) => {
                for ((kx, vx), (ky, vy)) in x.iter().zip(y.iter()) {
                    if kx != ky {
                        return Some(format!("{path}: field {kx} against {ky}"));
                    }
                    if let Some(found) = walk(vx, vy, &format!("{path}.{kx}")) {
                        return Some(found);
                    }
                }
                (x.len() != y.len()).then(|| format!("{path}: {} fields against {}", x.len(), y.len()))
            }
            _ => (!same_json(a, b)).then(|| format!("{path}: {a} against {b}")),
        }
    }
    walk(a, b, "$").unwrap_or_else(|| "no difference".to_owned())
}

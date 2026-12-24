//! What the golden tests share: the cases the JavaScript answered, and how a Rust answer is compared with them.
#![allow(dead_code)]

pub mod stand_in;
pub mod world;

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
    let list: Vec<Value> = serde_json::from_str(&text).expect("golden is JSON");
    list.into_iter()
        .map(|case| Case {
            f: case.text("f").unwrap_or_default().to_owned(),
            a: case.list("a").to_vec(),
            r: case.get("r").cloned(),
            err: case.text("err").map(str::to_owned),
        })
        .collect()
}

fn show(result: &Result<Value, String>) -> String {
    match result {
        Ok(value) => serde_json::to_string(value).unwrap_or_default().chars().take(500).collect(),
        Err(error) => format!("error: {error}"),
    }
}

/// Whether two answers are the same, down to the order of the fields of an object (`order` off: the fields may come in any order).
fn same(a: &Result<Value, String>, b: &Result<Value, String>, order: bool) -> bool {
    match (a, b) {
        (Ok(x), Ok(y)) if order => serde_json::to_string(x).ok() == serde_json::to_string(y).ok(),
        _ => a == b,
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
        // A program's environment has no order.
        if !same(&got, &want, case.f != "buildArtifactEnv") {
            let given = serde_json::to_string(&case.a).unwrap_or_default().chars().take(300).collect::<String>();
            bad.push(format!("{} {given}\n   want {}\n   got  {}", case.f, show(&want), show(&got)));
        }
    }
    assert!(bad.is_empty(), "{} of {count} cases differ:\n{}", bad.len(), bad.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
    count
}
